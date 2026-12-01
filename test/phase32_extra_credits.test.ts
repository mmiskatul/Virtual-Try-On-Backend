import './setup_env.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server.js';
import { db } from '../src/infrastructure/database.js';
import { billingCreditService } from '../src/modules/billing/billing.service.js';
import { seedTestUsers } from './helpers.js';

const app = createApp('all');
let headers: Record<string, string>;

function shop(id: string, quota: number) {
  const now = Date.now();
  db.createTenant({ id, name: id, slug: id, status: 'ACTIVE', contactEmail: `${id}@x.example`, createdAt: now, updatedAt: now });
  db.updateSubscription(id, { tryOnMonthlyQuota: quota });
}
const reserve = (tenantId: string) => db.reserveGeneration({ tenantId, productId: 'p', category: 'tops' });
const grant = (tenantId: string, delta: number, promo = false) =>
  app.inject({ method: 'POST', url: `/api/v1/admin/tenants/${tenantId}/credits/grant`, headers, payload: { delta, promo, reason: 'Support goodwill' } });
const state = (tenantId: string) => {
  const sub = db.getSubscription(tenantId)!;
  return { used: sub.tryOnUsed, extra: sub.extraCredits ?? 0 };
};

describe('Phase 32: extra credits work beyond the monthly limit', () => {
  beforeAll(async () => {
    seedTestUsers();
    const login = await app.inject({
      method: 'POST', url: '/api/v1/admin/auth/login',
      payload: { email: 'admin@vton-platform.io', password: 'Test-Admin-Pass-1' },
    });
    headers = { Authorization: `Bearer ${JSON.parse(login.body).token}` };
  });

  it('gives a shop no free extra try-ons: extra credits start at zero', async () => {
    shop('shop_zero', 2);
    expect(await billingCreditService.getCreditBalance('shop_zero')).toMatchObject({ availableCredits: 2, allowanceRemaining: 2, extraCredits: 0 });
    for (let i = 0; i < 2; i++) expect(reserve('shop_zero').ok).toBe(true);
    expect(reserve('shop_zero')).toEqual({ ok: false, error: 'QUOTA_EXHAUSTED' });
    expect(await billingCreditService.getCreditBalance('shop_zero')).toMatchObject({ availableCredits: 0, reservedCredits: 2 });
  });

  it('spends the allowance first, then extra credits, and gives a failed try-on back to where it came from', async () => {
    shop('shop_order', 1);
    const res = await grant('shop_order', 2);
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).data.account).toMatchObject({ availableCredits: 3, allowanceRemaining: 1, extraCredits: 2 });

    const first = reserve('shop_order');
    expect(state('shop_order')).toEqual({ used: 1, extra: 2 });
    const second = reserve('shop_order');
    const third = reserve('shop_order');
    expect(state('shop_order')).toEqual({ used: 1, extra: 0 });
    expect(reserve('shop_order').ok).toBe(false);
    if (!first.ok || !second.ok || !third.ok) throw new Error('expected three try-ons');

    db.finalizeGeneration(second.job.id, 'FAILED'); // paid with an extra credit
    expect(state('shop_order')).toEqual({ used: 1, extra: 1 });
    db.finalizeGeneration(first.job.id, 'FAILED'); // paid from the allowance
    expect(state('shop_order')).toEqual({ used: 0, extra: 1 });
    db.finalizeGeneration(first.job.id, 'FAILED'); // a repeated report changes nothing
    db.finalizeGeneration(third.job.id, 'COMPLETED');
    expect(state('shop_order')).toEqual({ used: 0, extra: 1 });
  });

  it('lets exactly as many simultaneous try-ons through as there are credits', async () => {
    shop('shop_race', 0);
    expect((await grant('shop_race', 3, true)).statusCode).toBe(200);
    const results = await Promise.all([1, 2, 3, 4, 5].map(async () => reserve('shop_race')));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
  });

  it('keeps extra credits through a plan change', async () => {
    shop('shop_plan', 500);
    expect((await grant('shop_plan', 25)).statusCode).toBe(200);
    for (const planSlug of ['PRO', 'STARTER'] as const) {
      await billingCreditService.changeTenantPlan({ tenantId: 'shop_plan', planSlug, actorId: 'test', actorRole: 'SUPER_ADMIN' });
      expect(state('shop_plan').extra).toBe(25);
    }
  });

  it('removes only extra credits, stops at zero, and records what really changed', async () => {
    shop('shop_deduct', 10);
    expect((await grant('shop_deduct', 5, true)).statusCode).toBe(200);
    expect((await grant('shop_deduct', -100)).statusCode).toBe(200);
    expect(state('shop_deduct')).toEqual({ used: 0, extra: 0 });
    expect((await billingCreditService.listLedger('shop_deduct')).map((e) => [e.type, e.delta, e.balanceAfter])).toEqual([
      ['MANUAL_DEDUCT', -5, 0],
      ['PROMO_GRANT', 5, 5],
    ]);
    const nothing = await grant('shop_deduct', -1);
    expect(nothing.statusCode, nothing.body).toBe(409);
  });
});
