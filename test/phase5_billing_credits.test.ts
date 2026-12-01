import './setup_env.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server.js';
import { seedTestUsers } from './helpers.js';
import { billingCreditService } from '../src/modules/billing/billing.service.js';
import { db } from '../src/infrastructure/database.js';

describe('Phase 5: Plans, Entitlements, Invoices & Atomic Credit Accounting', () => {
  beforeAll(() => {
    seedTestUsers();
  });

  it('never lets try-ons overdraw the allowance plus extra credits', async () => {
    const tenantId = `tenant_race_${Date.now()}`;
    const now = Date.now();
    db.createTenant({ id: tenantId, name: 'Race', slug: tenantId, status: 'ACTIVE', contactEmail: 'r@x.example', createdAt: now, updatedAt: now });
    db.updateSubscription(tenantId, { tryOnMonthlyQuota: 1 });
    await billingCreditService.adjustCredits({
      tenantId,
      delta: 2,
      promo: true,
      reason: 'Grant 2 promo units for race check',
      actorId: 'test_admin',
      actorRole: 'SUPER_ADMIN',
    });

    // 1 from the allowance + 2 extra: of 5 simultaneous try-ons strictly 3 must win, 2 fail
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(async () => db.reserveGeneration({ tenantId, productId: 'p', category: 'tops' }))
    );

    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok)).toHaveLength(2);

    expect(await billingCreditService.getCreditBalance(tenantId)).toMatchObject({
      availableCredits: 0,
      allowanceRemaining: 0,
      extraCredits: 0,
      reservedCredits: 3,
    });
  });

  it('supports brand subscription upgrades, invoice creation, and admin promo credit grants', async () => {
    const app = createApp('all');

    const plansRes = await app.inject({ method: 'GET', url: '/api/v1/plans' });
    expect(plansRes.statusCode).toBe(200);
    const plans = JSON.parse(plansRes.body).data.plans;
    expect(plans.length).toBeGreaterThanOrEqual(3);

    const brandLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'elena@auraatelier.com', password: 'Test-Brand-Pass-1' },
    });
    const { token: brandToken, tenant } = JSON.parse(brandLogin.body);

    const subRes = await app.inject({
      method: 'POST',
      url: '/api/v1/brand/billing/subscribe',
      headers: { Authorization: `Bearer ${brandToken}` },
      payload: { planSlug: 'ENTERPRISE', billingInterval: 'ANNUAL' },
    });
    expect(subRes.statusCode).toBe(200);
    const subBody = JSON.parse(subRes.body).data;
    expect(subBody.subscription.plan).toBe('ENTERPRISE');
    expect(subBody.invoice.invoiceNo).toMatch(/^INV-/);
    expect(subBody.invoice.status).toBe('PAID');

    // Admin grants +250 promo credits with mandatory audit reason
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/login',
      payload: { email: 'admin@vton-platform.io', password: 'Test-Admin-Pass-1' },
    });
    const adminToken = JSON.parse(adminLogin.body).token;

    const grantRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/tenants/${tenant.id}/credits/grant`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { delta: 250, promo: true, reason: 'Launch partner campaign credit boost' },
    });
    expect(grantRes.statusCode).toBe(200);
    const grantData = JSON.parse(grantRes.body).data;
    expect(grantData.account.extraCredits).toBe(250);

    const billingRes = await app.inject({
      method: 'GET',
      url: '/api/v1/brand/billing',
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    expect(billingRes.statusCode).toBe(200);
    const billingData = JSON.parse(billingRes.body).data;
    expect(billingData.invoices.length).toBeGreaterThanOrEqual(1);
    expect(billingData.ledger.length).toBeGreaterThanOrEqual(1);

    await app.close();
  });
});

