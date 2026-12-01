import './setup_env.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { billingMonth } from '../src/domain/billing_month.js';

/** Needs a real PostgreSQL (see phase29). The recount step rewrites every shop whose usage month is empty. */
const HAS_DB = Boolean(process.env.TEST_DATABASE_URL);

async function boot() {
  vi.resetModules();
  process.env.DB_SNAPSHOT_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vton-restart-')), 'db.json');
  const { db } = await import('../src/infrastructure/database.js');
  const { getGlobalPrisma } = await import('../src/infrastructure/prisma.js');
  await vi.waitFor(() => expect(getGlobalPrisma()).toBeTruthy(), { timeout: 20000, interval: 100 });
  const prisma = getGlobalPrisma()!;
  await vi.waitFor(async () => expect(await prisma.user.count()).toBeGreaterThan(0), { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 1500)); // let the startup load finish
  return { db, prisma };
}

const SHOPS = ['tenant_month_old', 'tenant_month_blank', 'tenant_month_current', 'tenant_month_records', 'tenant_month_idle'];

describe.skipIf(!HAS_DB)('Phase 34: the monthly reset and the one-time recount in PostgreSQL', () => {
  it('resets from the saved month only, and recounts this month once', { timeout: 90000 }, async () => {
    let server = await boot();
    const { prisma } = server;
    await prisma.usageLedger.deleteMany({ where: { tenantId: { in: SHOPS } } });
    await prisma.tenant.deleteMany({ where: { id: { in: SHOPS } } });
    const put = async (id: string, used: number, period: string, extra = 0) => {
      await prisma.tenant.create({ data: { id, name: id, slug: id, contactEmail: `${id}@x.example`, createdAt: 1n, updatedAt: 1n } });
      await prisma.subscription.create({
        data: { id: `sub_${id}`, tenantId: id, tryOnMonthlyQuota: 500, tryOnUsed: used, usagePeriod: period, extraCredits: extra, updatedAt: 1n },
      });
    };
    const row = async (id: string) => {
      const s = await server.prisma.subscription.findUniqueOrThrow({ where: { tenantId: id } });
      return { used: s.tryOnUsed, month: s.usagePeriod, extra: s.extraCredits };
    };
    const month = billingMonth();
    await put('tenant_month_old', 480, '2000-01', 3);
    await put('tenant_month_blank', 300, '');
    await put('tenant_month_current', 200, month);

    // ---- restart in a later month ----
    server = await boot();
    for (const id of SHOPS.slice(0, 3)) {
      await vi.waitFor(() => expect(server.db.getSubscription(id)).toBeTruthy(), { timeout: 20000 });
    }
    await server.db.whenSaved();
    expect(await row('tenant_month_old')).toEqual({ used: 0, month, extra: 3 });
    expect(await row('tenant_month_blank')).toEqual({ used: 300, month, extra: 0 });
    expect(await row('tenant_month_current')).toEqual({ used: 200, month, extra: 0 });

    // A server holding an out-of-date copy cannot clear a count that already belongs to this month.
    const { PrismaDatabase } = await import('../src/infrastructure/prisma_database.js');
    const direct = new PrismaDatabase(process.env.TEST_DATABASE_URL!);
    await direct.init();
    await direct.startUsageMonth('tenant_month_current', month);
    expect(await row('tenant_month_current')).toEqual({ used: 200, month, extra: 0 });

    // ---- the one-time recount: records on both sides of midnight on the 1st in Bangladesh ----
    await put('tenant_month_records', 500, '');
    await put('tenant_month_idle', 90, '');
    const [year, mm] = month.split('-').map(Number);
    const monthStart = Date.UTC(year, mm - 1, 1) - 6 * 60 * 60 * 1000;
    const records: Array<[string, number, string, string]> = [
      ['before_midnight', monthStart - 1, 'CONSUMED', 'ALLOWANCE'],
      ['at_midnight', monthStart, 'CONSUMED', 'ALLOWANCE'],
      ['running', monthStart + 1000, 'RESERVED', 'ALLOWANCE'],
      ['failed', monthStart + 2000, 'RELEASED', 'ALLOWANCE'],
      ['paid_with_extra', monthStart + 3000, 'CONSUMED', 'EXTRA'],
    ];
    for (const [id, when, status, creditSource] of records) {
      await server.prisma.usageLedger.create({
        data: {
          id: `led_${id}`, generationId: `gen_${id}`, tenantId: 'tenant_month_records', billingPeriod: 'any',
          reservedUnits: 1, status, creditSource, createdAt: BigInt(when), updatedAt: BigInt(when),
        },
      });
    }
    const sql = fs.readFileSync('prisma/one_off/recount_this_month.sql', 'utf8');
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query("SET TIME ZONE 'UTC'"); // like a hosted database
      await client.query(sql);
      expect(await row('tenant_month_records')).toEqual({ used: 2, month, extra: 0 });
      expect(await row('tenant_month_idle')).toEqual({ used: 0, month, extra: 0 });
      expect(await row('tenant_month_current')).toEqual({ used: 200, month, extra: 0 });
      // Running it again changes nothing, even after more try-ons.
      await server.prisma.subscription.update({ where: { tenantId: 'tenant_month_records' }, data: { tryOnUsed: 7 } });
      await client.query(sql);
      expect(await row('tenant_month_records')).toEqual({ used: 7, month, extra: 0 });
    } finally {
      await client.end();
    }
  });
});
