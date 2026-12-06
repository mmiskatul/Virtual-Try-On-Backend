import './setup_env.js';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server.js';
import { seedTestUsers } from './helpers.js';
import { db } from '../src/infrastructure/database.js';
import { paymentService } from '../src/modules/billing/payments/payment.service.js';
import { listPayments } from '../src/modules/billing/payments/payment.store.js';

describe('Phase 35: payment gateway checkout and the plan builder', () => {
  const app = createApp('all');
  let brand: { token: string; tenant: { id: string } };
  let admin: { token: string };

  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  const subscribe = (planSlug: string, billingInterval = 'MONTHLY') =>
    app.inject({ method: 'POST', url: '/api/v1/brand/billing/subscribe', headers: auth(brand.token), payload: { planSlug, billingInterval } });
  const sandboxComplete = (paymentId: string, result: string) =>
    app.inject({ method: 'POST', url: `/api/v1/payments/sandbox/${paymentId}/complete`, payload: { result } });

  beforeAll(async () => {
    seedTestUsers();
    brand = JSON.parse((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'elena@auraatelier.com', password: 'Test-Brand-Pass-1' } })).body);
    admin = JSON.parse((await app.inject({ method: 'POST', url: '/api/v1/admin/auth/login', payload: { email: 'admin@vton-platform.io', password: 'Test-Admin-Pass-1' } })).body);
  });
  afterAll(() => { delete process.env.PAYMENT_PROVIDER; });

  it('records "Pay" as paid straight away while no payment company is connected (simulated)', async () => {
    delete process.env.PAYMENT_PROVIDER;
    db.updateSubscription(brand.tenant.id, { plan: 'STARTER' });
    const status = JSON.parse((await app.inject({ method: 'GET', url: '/api/v1/brand/billing/payment-status', headers: auth(brand.token) })).body).data;
    expect(status).toMatchObject({ simulated: true, onlinePayment: false });

    const res = await subscribe('PRO');
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.mode).toBe('paid');
    expect(data.subscription.plan).toBe('PRO');
    expect(data.invoice.status).toBe('PAID');

    const after = JSON.parse((await app.inject({ method: 'GET', url: '/api/v1/brand/billing/payment-status', headers: auth(brand.token) })).body).data;
    expect(after.hasPaid).toBe(true);
    const list = JSON.parse((await app.inject({ method: 'GET', url: '/api/v1/admin/payments?status=PAID', headers: auth(admin.token) })).body).data.payments;
    expect(list.some((p: any) => p.id === data.paymentId && p.provider === 'simulated')).toBe(true);
  });

  it('switches plans directly in manual billing mode (PAYMENT_PROVIDER=none)', async () => {
    process.env.PAYMENT_PROVIDER = 'none';
    const res = await subscribe('PRO');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data.mode).toBe('direct');
  });

  it('does not grant a paid plan until the gateway confirms payment', async () => {
    process.env.PAYMENT_PROVIDER = 'sandbox';
    db.updateSubscription(brand.tenant.id, { plan: 'STARTER' });

    const res = await subscribe('ENTERPRISE', 'ANNUAL');
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.mode).toBe('redirect');
    expect(data.gatewayUrl).toContain(`/api/v1/payments/sandbox/${data.paymentId}`);
    // 4790 + 8% tax, computed on the server, never taken from the browser
    expect(data.amount).toBeCloseTo(5173.2, 2);
    expect(db.getSubscription(brand.tenant.id)?.plan).toBe('STARTER');

    const done = await sandboxComplete(data.paymentId, 'paid');
    expect(done.statusCode).toBe(303);
    expect(done.headers.location).toContain('payment=success');
    expect(db.getSubscription(brand.tenant.id)?.plan).toBe('ENTERPRISE');

    // Returning twice (browser redirect plus gateway notice) must not issue a second invoice.
    const before = (await app.inject({ method: 'GET', url: '/api/v1/brand/billing', headers: auth(brand.token) }));
    const invoicesBefore = JSON.parse(before.body).data.invoices.length;
    await sandboxComplete(data.paymentId, 'paid');
    const after = JSON.parse((await app.inject({ method: 'GET', url: '/api/v1/brand/billing', headers: auth(brand.token) })).body).data.invoices.length;
    expect(after).toBe(invoicesBefore);

    const look = await app.inject({ method: 'GET', url: `/api/v1/brand/billing/payments/${data.paymentId}`, headers: auth(brand.token) });
    expect(JSON.parse(look.body).data.payment).toMatchObject({ status: 'PAID', planSlug: 'ENTERPRISE' });
  });

  it('keeps the old plan and records the reason when payment fails or is cancelled', async () => {
    process.env.PAYMENT_PROVIDER = 'sandbox';
    db.updateSubscription(brand.tenant.id, { plan: 'STARTER' });
    const failed = JSON.parse((await subscribe('PRO')).body).data;
    expect((await sandboxComplete(failed.paymentId, 'failed')).headers.location).toContain('payment=failed');
    const cancelled = JSON.parse((await subscribe('PRO')).body).data;
    expect((await sandboxComplete(cancelled.paymentId, 'cancelled')).headers.location).toContain('payment=cancelled');
    expect(db.getSubscription(brand.tenant.id)?.plan).toBe('STARTER');

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/payments?status=FAILED', headers: auth(admin.token) });
    const rows = JSON.parse(list.body).data.payments;
    expect(rows.some((p: any) => p.id === failed.paymentId && p.failureReason)).toBe(true);
  });

  it('refuses a "paid" answer whose amount differs, and callbacks for a gateway that is not active', async () => {
    process.env.PAYMENT_PROVIDER = 'sandbox';
    db.updateSubscription(brand.tenant.id, { plan: 'STARTER' });
    const co = JSON.parse((await subscribe('PRO')).body).data;
    const payment = (await listPayments({ tenantId: brand.tenant.id })).find((x) => x.id === co.paymentId)!;

    const underpaid = { name: 'sandbox' as const, createSession: async () => ({ gatewayUrl: '' }),
      verify: async () => ({ outcome: 'PAID' as const, amount: 1, currency: payment.currency, tranId: payment.providerRef }) };
    const result = await paymentService.handleReturn(underpaid, 'success', { tran_id: payment.providerRef, val_id: 'x' });
    expect(result?.status).toBe('FAILED');
    expect(result?.failureReason).toContain('different');
    expect(db.getSubscription(brand.tenant.id)?.plan).toBe('STARTER');

    // a real gateway endpoint is not served while another provider is active
    const forged = await app.inject({ method: 'POST', url: '/api/v1/payments/sslcommerz/success', payload: { tran_id: payment.providerRef, val_id: 'x' } });
    expect(forged.statusCode).toBe(404);
    expect(db.getSubscription(brand.tenant.id)?.plan).toBe('STARTER');

    // an unknown transaction id changes nothing
    expect(await paymentService.handleReturn(underpaid, 'success', { tran_id: 'VT-nope', val_id: 'x' })).toBeUndefined();
  });

  it('builds, edits, hides and deletes a custom plan; the slug is permanent', async () => {
    delete process.env.PAYMENT_PROVIDER;
    const create = await app.inject({
      method: 'POST', url: '/api/v1/admin/plans', headers: auth(admin.token),
      payload: {
        slug: 'boutique-plus', name: 'Boutique Plus', description: 'Custom', monthlyPrice: 99, annualPrice: 990, trialDays: 7,
        entitlements: [{ featureKey: 'max_products', state: 'LIMIT', limitValue: 120 }, { featureKey: 'monthly_tryons', state: 'LIMIT', limitValue: 1200 }],
      },
    });
    expect(create.statusCode).toBe(201);
    const plan = JSON.parse(create.body).data.plan;
    expect(plan.slug).toBe('BOUTIQUE-PLUS');
    expect(plan.id).toBe('plan_boutique-plus');

    // a brand can pick the new plan and gets its limits
    const sub = await subscribe('BOUTIQUE-PLUS');
    expect(sub.statusCode).toBe(200);
    expect(db.getSubscription(brand.tenant.id)).toMatchObject({ plan: 'BOUTIQUE-PLUS', productLimit: 120, tryOnMonthlyQuota: 1200 });

    // duplicate slug under another id is refused; the slug cannot change
    const dup = await app.inject({ method: 'POST', url: '/api/v1/admin/plans', headers: auth(admin.token), payload: { id: 'other', slug: 'PRO', name: 'Dup Plan', monthlyPrice: 1, annualPrice: 1 } });
    expect(dup.statusCode).toBe(409);
    const rename = await app.inject({ method: 'POST', url: '/api/v1/admin/plans', headers: auth(admin.token), payload: { id: plan.id, slug: 'RENAMED', name: 'Dup Plan', monthlyPrice: 1, annualPrice: 1 } });
    expect(rename.statusCode).toBe(409);

    // in use -> cannot delete; built-in -> cannot delete; unused -> deleted
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/plans/${plan.id}`, headers: auth(admin.token) })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/plans/plan_pro', headers: auth(admin.token) })).statusCode).toBe(409);
    db.updateSubscription(brand.tenant.id, { plan: 'STARTER' });
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/plans/${plan.id}`, headers: auth(admin.token) })).statusCode).toBe(200);
    expect((await subscribe('BOUTIQUE-PLUS')).statusCode).toBe(404);
  });
});


