import './setup_env.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Needs a real PostgreSQL (see phase29 for how to set one up). This test's shop and the credit history are reset.
 * When running several database tests together, add --no-file-parallelism: they share the one database.
 */
const HAS_DB = Boolean(process.env.TEST_DATABASE_URL);
const TENANT = 'tenant_credits';

/** Starts the server with nothing in memory, as a real restart would. Only PostgreSQL carries over. */
async function boot() {
  vi.resetModules();
  process.env.DB_SNAPSHOT_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vton-restart-')), 'db.json');
  const { db } = await import('../src/infrastructure/database.js');
  const { getGlobalPrisma } = await import('../src/infrastructure/prisma.js');
  const { createApp } = await import('../src/server.js');
  const { billingCreditService } = await import('../src/modules/billing/billing.service.js');
  await vi.waitFor(() => expect(getGlobalPrisma()).toBeTruthy(), { timeout: 20000, interval: 100 });
  const prisma = getGlobalPrisma()!;
  await vi.waitFor(async () => expect(await prisma.user.count()).toBeGreaterThan(0), { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 1500)); // let the startup load finish
  const app = createApp('all');
  await app.ready();

  const login = await app.inject({
    method: 'POST', url: '/api/v1/admin/auth/login',
    payload: { email: 'admin@vton-platform.io', password: 'Test-Admin-Pass-1' },
  });
  expect(login.statusCode, login.body).toBe(200);
  const headers = { Authorization: `Bearer ${JSON.parse(login.body).token}` };

  const grant = (delta: number, promo: boolean, reason: string) =>
    app.inject({ method: 'POST', url: `/api/v1/admin/tenants/${TENANT}/credits/grant`, headers, payload: { delta, promo, reason } });
  /** What PostgreSQL holds, once every queued try-on write has landed. */
  const saved = async () => {
    await db.whenSaved();
    const row = await prisma.subscription.findUniqueOrThrow({ where: { tenantId: TENANT } });
    return { used: row.tryOnUsed, extra: row.extraCredits };
  };
  const reserve = () => db.reserveGeneration({ tenantId: TENANT, productId: 'p', category: 'tops' });
  const history = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/control-plane/snapshot', headers });
    expect(res.statusCode, res.body).toBe(200);
    return JSON.parse(res.body).data.creditLedger as any[] | undefined;
  };
  const loaded = () => vi.waitFor(() => expect(db.getSubscription(TENANT)).toBeTruthy(), { timeout: 20000 });
  return { app, db, prisma, billingCreditService, grant, saved, reserve, history, loaded };
}

describe.skipIf(!HAS_DB)('Phase 31: credit balances and history survive a restart', () => {
  it('never forgets, overwrites or double counts credits', { timeout: 120000 }, async () => {
    // ---- prepare a clean shop with a monthly allowance of 2 ----
    let server = await boot();
    if (!server.db.getTenantById(TENANT)) {
      const now = Date.now();
      server.db.createTenant({ id: TENANT, name: 'Credits', slug: 'credits', status: 'ACTIVE', contactEmail: 'c@credits.example', createdAt: now, updatedAt: now });
    }
    await vi.waitFor(async () => expect(await server.prisma.subscription.count({ where: { tenantId: TENANT } })).toBe(1), { timeout: 20000 });
    await server.db.whenSaved();
    await server.prisma.aiCreditLedger.deleteMany();
    await server.prisma.usageLedger.deleteMany({ where: { tenantId: TENANT } });
    await server.prisma.generationJob.deleteMany({ where: { tenantId: TENANT } });
    await server.prisma.subscription.update({
      where: { tenantId: TENANT },
      data: { plan: 'STARTER', tryOnMonthlyQuota: 2, tryOnUsed: 0, extraCredits: 0, status: 'ACTIVE' },
    });
    await server.app.close();

    // ---- two grants ----
    server = await boot();
    await server.loaded();
    expect((await server.grant(3, false, 'Goodwill top-up')).statusCode).toBe(200);
    expect((await server.grant(1, true, 'Launch promo')).statusCode).toBe(200);
    expect(await server.saved()).toEqual({ used: 0, extra: 4 });
    await server.app.close();

    // ---- restart: the next grant builds on the saved balance, and history is still there ----
    server = await boot();
    await server.loaded();
    expect((await server.history())?.map((e) => e.reason)).toEqual(['Launch promo', 'Goodwill top-up']);
    const third = await server.grant(1, false, 'After first restart');
    expect(third.statusCode, third.body).toBe(200);
    expect(await server.saved()).toEqual({ used: 0, extra: 5 });
    expect(JSON.parse(third.body).data.account).toMatchObject({ allowanceRemaining: 2, extraCredits: 5, availableCredits: 7 });

    // Two try-ons use the allowance, two more use extra credits.
    const jobs = [server.reserve(), server.reserve(), server.reserve(), server.reserve()].map((r) => {
      if (!r.ok) throw new Error(r.error);
      return r.job;
    });
    expect(await server.saved()).toEqual({ used: 2, extra: 3 });
    const sources = await server.prisma.usageLedger.findMany({ where: { tenantId: TENANT } });
    expect(sources.map((s) => s.creditSource).sort()).toEqual(['ALLOWANCE', 'ALLOWANCE', 'EXTRA', 'EXTRA']);
    await server.app.close();

    // ---- restart with those four still running: each failure goes back to where it came from ----
    server = await boot();
    await server.loaded();
    server.db.finalizeGeneration(jobs[3].id, 'FAILED'); // extra
    expect(await server.saved()).toEqual({ used: 2, extra: 4 });
    server.db.finalizeGeneration(jobs[0].id, 'FAILED'); // allowance
    expect(await server.saved()).toEqual({ used: 1, extra: 4 });

    // A try-on saved at the same moment as a grant must not undo the grant.
    const during = server.grant(10, false, 'While busy');
    expect(server.reserve().ok).toBe(true); // takes the freed allowance
    expect(server.reserve().ok).toBe(true); // takes an extra credit
    expect((await during).statusCode).toBe(200);
    expect(await server.saved()).toEqual({ used: 2, extra: 13 });

    // A plan change moves the allowance only.
    await server.billingCreditService.changeTenantPlan({ tenantId: TENANT, planSlug: 'PRO', actorId: 'test', actorRole: 'SUPER_ADMIN' });
    expect((await server.saved()).extra).toBe(13);

    // Several changes at once must all count; a large deduction stops at zero and records what was removed.
    const together = await Promise.all([1, 2, 3, 4, 5].map((i) => server.grant(10, false, `Parallel ${i}`)));
    expect(together.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect((await server.saved()).extra).toBe(63);
    expect((await server.grant(-100000, false, 'Close out')).statusCode).toBe(200);
    expect((await server.saved()).extra).toBe(0);
    expect((await server.history())?.[0]).toMatchObject({ reason: 'Close out', delta: -63, balanceAfter: 0 });

    // If the history cannot be written, the balance must not change and the admin must be told.
    expect((await server.grant(7, false, 'Before outage')).statusCode).toBe(200);
    await server.prisma.$executeRawUnsafe('ALTER TABLE ai_credit_ledger RENAME TO ai_credit_ledger_hidden');
    try {
      for (const delta of [999, -5]) {
        const failed = await server.grant(delta, false, 'Cannot be recorded');
        expect(failed.statusCode).toBeGreaterThanOrEqual(500);
        expect((await server.saved()).extra).toBe(7);
        expect(server.db.getSubscription(TENANT)!.extraCredits).toBe(7);
      }
      expect(await server.history()).toBeUndefined();
    } finally {
      await server.prisma.$executeRawUnsafe('ALTER TABLE ai_credit_ledger_hidden RENAME TO ai_credit_ledger');
    }
    await server.app.close();
  });
});
