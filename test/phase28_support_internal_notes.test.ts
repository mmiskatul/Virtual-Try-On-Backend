import './setup_env.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server.js';
import { seedTestUsers } from './helpers.js';

describe('Phase 28: internal ticket notes stay inside the admin console', () => {
  beforeAll(() => {
    seedTestUsers();
  });

  it('returns admin replies to the requester but never internal notes', async () => {
    const app = createApp('all');
    const signIn = async (url: string, email: string, password: string) => {
      const res = await app.inject({ method: 'POST', url, payload: { email, password } });
      expect(res.statusCode).toBe(200);
      return { Authorization: `Bearer ${JSON.parse(res.body).token}` };
    };
    const admin = await signIn('/api/v1/admin/auth/login', 'admin@vton-platform.io', 'Test-Admin-Pass-1');
    const customer = await signIn('/api/v1/marketplace/auth/login', 'sarah.miller@example.com', 'Test-Customer-Pass-1');

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/support/tickets',
      headers: customer,
      payload: { subject: 'Order is late', message: 'Where is my order?' },
    });
    expect(created.statusCode).toBe(201);
    const ticketId = JSON.parse(created.body).data.ticket.id;

    for (const [message, internal] of [['Customer has 3 past refunds', true], ['It ships tomorrow', false]] as const) {
      const reply = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/support/tickets/${ticketId}`,
        headers: admin,
        payload: { message, internal },
      });
      expect(reply.statusCode).toBe(200);
    }

    const seen = await app.inject({ method: 'GET', url: '/api/v1/support/tickets', headers: customer });
    expect(seen.statusCode).toBe(200);
    const mine = JSON.parse(seen.body).data.tickets.find((t: any) => t.id === ticketId);
    expect(mine.messages.map((m: any) => m.body)).toEqual(['Where is my order?', 'It ships tomorrow']);
    expect(seen.body).not.toContain('Customer has 3 past refunds');

    // Hiding the note from the requester must not delete it from the admin's copy.
    const adminList = await app.inject({ method: 'GET', url: '/api/v1/admin/support/tickets', headers: admin });
    expect(adminList.body).toContain('Customer has 3 past refunds');

    await app.close();
  });
});
