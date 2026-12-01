import './setup_env.js';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server.js';
import { db } from '../src/infrastructure/database.js';
import { seedTestUsers } from './helpers.js';

describe('Phase 30: a privacy request belongs to a shop only when the person does', () => {
  it('leaves the shop empty for a shopper and keeps it for a shop owner', async () => {
    seedTestUsers();
    const now = Date.now();
    db.createTenant({ id: 'tenant_aura', name: 'Aura', slug: 'aura', status: 'ACTIVE', contactEmail: 'a@aura.example', createdAt: now, updatedAt: now });
    const app = createApp('all');
    const requestDeletion = async (loginUrl: string, email: string, password: string) => {
      const login = await app.inject({ method: 'POST', url: loginUrl, payload: { email, password } });
      expect(login.statusCode, login.body).toBe(200);
      const res = await app.inject({
        method: 'POST', url: '/api/v1/account/delete-request', payload: {},
        headers: { Authorization: `Bearer ${JSON.parse(login.body).token}` },
      });
      expect(res.statusCode, res.body).toBe(200);
      return JSON.parse(res.body).data.governanceRequest;
    };

    const shopper = await requestDeletion('/api/v1/marketplace/auth/login', 'sarah.miller@example.com', 'Test-Customer-Pass-1');
    expect(shopper.requester).toBe('sarah.miller@example.com');
    expect(shopper.tenantId).toBeUndefined();

    const owner = await requestDeletion('/api/v1/auth/login', 'elena@auraatelier.com', 'Test-Brand-Pass-1');
    expect(owner.tenantId).toBe('tenant_aura');

    await app.close();
  });
});
