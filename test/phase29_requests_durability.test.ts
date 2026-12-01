import './setup_env.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Runs only against a real PostgreSQL, because "survives a restart" cannot be proven in memory:
 *   TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/vtry_test npx prisma db push --url "$TEST_DATABASE_URL"
 *   TEST_DATABASE_URL=... npx vitest run test/phase29
 * config.ts refuses any URL that is not local or a "test" database.
 */
const HAS_DB = Boolean(process.env.TEST_DATABASE_URL);

/** Starts the server with nothing in memory, as a real restart would. Only PostgreSQL carries over. */
async function boot() {
  vi.resetModules();
  process.env.DB_SNAPSHOT_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vton-restart-')), 'db.json');
  const { db } = await import('../src/infrastructure/database.js');
  const { getGlobalPrisma } = await import('../src/infrastructure/prisma.js');
  const { createApp } = await import('../src/server.js');
  await vi.waitFor(() => expect(getGlobalPrisma()).toBeTruthy(), { timeout: 20000, interval: 100 });
  const app = createApp('all');
  await app.ready();

  const signIn = async (url: string, email: string, password: string) => {
    const res = await app.inject({ method: 'POST', url, payload: { email, password } });
    expect(res.statusCode, res.body).toBe(200);
    return { Authorization: `Bearer ${JSON.parse(res.body).token}` };
  };
  return {
    app,
    db,
    prisma: getGlobalPrisma()!,
    admin: () => signIn('/api/v1/admin/auth/login', 'admin@vton-platform.io', 'Test-Admin-Pass-1'),
    shopper: () => signIn('/api/v1/marketplace/auth/login', 'sarah.miller@example.com', 'Test-Customer-Pass-1'),
    otherShopper: () => signIn('/api/v1/marketplace/auth/login', 'other.shopper@example.com', 'Test-Customer-Pass-1'),
  };
}

describe.skipIf(!HAS_DB)('Phase 29: support tickets and privacy requests survive a restart', () => {
  it('keeps tickets, replies and privacy requests in PostgreSQL', { timeout: 90000 }, async () => {
    const first = await boot();
    const { seedTestUsers } = await import('./helpers.js');
    // Let the startup load finish before adding to it, so it cannot overwrite what the test creates.
    await vi.waitFor(async () => expect(await first.prisma.user.count()).toBeGreaterThan(0), { timeout: 20000 });
    await new Promise((r) => setTimeout(r, 1500));
    await first.prisma.supportTicket.deleteMany();
    await first.prisma.dataGovernanceRequest.deleteMany();
    if (!first.db.getUserByEmail('sarah.miller@example.com')) {
      const now = Date.now();
      first.db.createTenant({ id: 'tenant_aura', name: 'Aura', slug: 'aura', status: 'ACTIVE', contactEmail: 'a@aura.example', createdAt: now, updatedAt: now });
      seedTestUsers();
      first.db.createUser({
        id: 'user_other_shopper', name: 'Other Shopper', email: 'other.shopper@example.com',
        passwordHash: first.db.hashPassword('Test-Customer-Pass-1'), role: 'CUSTOMER', emailVerified: true, emailVerifiedAt: now, createdAt: now,
      });
    }
    await vi.waitFor(async () => expect(await first.prisma.user.count()).toBeGreaterThanOrEqual(4), { timeout: 20000 });

    let admin = await first.admin();
    let shopper = await first.shopper();
    const created = await first.app.inject({
      method: 'POST', url: '/api/v1/support/tickets', headers: shopper,
      payload: { subject: 'Order is late', message: 'Where is my order?', priority: 'HIGH' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const ticketId = JSON.parse(created.body).data.ticket.id;
    for (const payload of [
      { message: 'Customer has 3 past refunds', internal: true },
      { message: 'It ships tomorrow', status: 'WAITING_CUSTOMER', assignedAgent: 'Rafi' },
    ]) {
      const reply = await first.app.inject({ method: 'PATCH', url: `/api/v1/admin/support/tickets/${ticketId}`, headers: admin, payload });
      expect(reply.statusCode, reply.body).toBe(200);
    }
    const deletion = await first.app.inject({ method: 'POST', url: '/api/v1/account/delete-request', headers: shopper, payload: {} });
    expect(deletion.statusCode, deletion.body).toBe(200);
    const requestId = JSON.parse(deletion.body).data.governanceRequest.id;
    await first.app.close();

    // ---- restart ----
    const second = await boot();
    await vi.waitFor(() => expect(second.db.getUserByEmail('other.shopper@example.com')).toBeTruthy(), { timeout: 20000 });
    admin = await second.admin();
    shopper = await second.shopper();

    const snapshot = async () => {
      const res = await second.app.inject({ method: 'GET', url: '/api/v1/admin/control-plane/snapshot', headers: admin });
      expect(res.statusCode, res.body).toBe(200);
      return JSON.parse(res.body).data;
    };
    let data = await snapshot();
    const kept = data.tickets.find((t: any) => t.id === ticketId);
    expect(kept).toMatchObject({ status: 'WAITING_CUSTOMER', priority: 'HIGH', assignedAgent: 'Rafi', subject: 'Order is late' });
    expect(kept.messages.map((m: any) => [m.body, m.internal])).toEqual([
      ['Where is my order?', false],
      ['Customer has 3 past refunds', true],
      ['It ships tomorrow', false],
    ]);
    const keptRequest = data.governanceRequests.find((r: any) => r.id === requestId);
    expect(keptRequest).toMatchObject({ type: 'DELETE', status: 'PENDING_REVIEW', requester: 'sarah.miller@example.com' });
    // The shopper belongs to no shop, even though shops exist.
    expect(await second.prisma.tenant.count()).toBeGreaterThan(0);
    expect(keptRequest.tenantId).toBeUndefined();

    // Deleting a shop keeps its privacy requests; only the link is cleared.
    await second.prisma.tenant.create({
      data: { id: 'tenant_closing', name: 'Closing', slug: 'closing', contactEmail: 'c@closing.example', createdAt: BigInt(Date.now()), updatedAt: BigInt(Date.now()) },
    });
    const filed = await second.prisma.dataGovernanceRequest.create({
      data: { tenantId: 'tenant_closing', type: 'DELETE', requester: 'owner@closing.example', retentionDeadline: new Date() },
    });
    await second.prisma.tenant.delete({ where: { id: 'tenant_closing' } });
    const survivor = (await snapshot()).governanceRequests.find((r: any) => r.id === filed.id);
    expect(survivor).toMatchObject({ requester: 'owner@closing.example' });
    expect(survivor.tenantId).toBeUndefined();

    const mine = await second.app.inject({ method: 'GET', url: '/api/v1/support/tickets', headers: shopper });
    expect(JSON.parse(mine.body).data.tickets.map((t: any) => t.id)).toEqual([ticketId]);
    expect(mine.body).not.toContain('Customer has 3 past refunds');
    // Someone with no shop of their own must not match every ticket.
    const theirs = await second.app.inject({ method: 'GET', url: '/api/v1/support/tickets', headers: await second.otherShopper() });
    expect(JSON.parse(theirs.body).data.tickets).toEqual([]);

    // Both can still be worked on after the restart, and unknown ids are a clean 404.
    const done = await second.app.inject({ method: 'PATCH', url: `/api/v1/admin/governance/requests/${requestId}`, headers: admin, payload: { status: 'COMPLETED' } });
    expect(done.statusCode, done.body).toBe(200);
    data = await snapshot();
    expect(data.governanceRequests.find((r: any) => r.id === requestId).status).toBe('COMPLETED');
    for (const [url, payload] of [
      ['/api/v1/admin/support/tickets/does-not-exist', { status: 'CLOSED' }],
      ['/api/v1/admin/governance/requests/does-not-exist', { status: 'COMPLETED' }],
    ] as const) {
      const res = await second.app.inject({ method: 'PATCH', url, headers: admin, payload });
      expect(res.statusCode, res.body).toBe(404);
    }
    const badTenant = await second.app.inject({
      method: 'POST', url: '/api/v1/admin/support/tickets', headers: admin,
      payload: { tenantId: 'tenant_missing', requesterName: 'Dana', requesterEmail: 'dana@x.example', subject: 'Hello there', message: 'Hi there' },
    });
    expect(badTenant.statusCode, badTenant.body).toBe(400);

    // If the database cannot store a ticket, say so instead of pretending, and keep the rest of the console working.
    await second.prisma.$executeRawUnsafe('ALTER TABLE support_tickets RENAME TO support_tickets_hidden');
    try {
      const lost = await second.app.inject({
        method: 'POST', url: '/api/v1/support/tickets', headers: shopper,
        payload: { subject: 'Another one', message: 'Please help me' },
      });
      expect(lost.statusCode).toBeGreaterThanOrEqual(500);
      data = await snapshot();
      expect(data.tickets).toBeUndefined();
      expect(data.users.length).toBeGreaterThan(0);
    } finally {
      await second.prisma.$executeRawUnsafe('ALTER TABLE support_tickets_hidden RENAME TO support_tickets');
    }
    await second.app.close();
  });
});
