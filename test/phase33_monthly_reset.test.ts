import './setup_env.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import { db } from '../src/infrastructure/database.js';

/** Midnight in Bangladesh (UTC+6) is 18:00 UTC the day before. */
const LAST_MS_OF_DECEMBER = new Date('2026-12-31T17:59:59.999Z');
const FIRST_MS_OF_JANUARY = new Date('2026-12-31T18:00:00.000Z');
const MID_DECEMBER = new Date('2026-12-15T06:00:00.000Z');

const at = (when: Date) => vi.setSystemTime(when);
let counter = 0;
function shop(quota: number, extra = 0) {
  const id = `shop_month_${++counter}`;
  const now = Date.now();
  db.createTenant({ id, name: id, slug: id, status: 'ACTIVE', contactEmail: `${id}@x.example`, createdAt: now, updatedAt: now });
  db.updateSubscription(id, { tryOnMonthlyQuota: quota });
  if (extra) db.changeExtraCredits(id, extra);
  return id;
}
const reserve = (tenantId: string) => db.reserveGeneration({ tenantId, productId: 'p', category: 'tops' });
const take = (tenantId: string) => {
  const r = reserve(tenantId);
  if (!r.ok) throw new Error(r.error);
  return r.job;
};
const state = (tenantId: string) => {
  const sub = db.getSubscription(tenantId)!;
  return { used: sub.tryOnUsed, extra: sub.extraCredits ?? 0, month: sub.usagePeriod };
};

describe('Phase 33: the monthly allowance resets on the calendar month in Bangladesh time', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it('resets exactly at midnight in Bangladesh and keeps extra credits', () => {
    at(MID_DECEMBER);
    const id = shop(2, 1);
    for (let i = 0; i < 3; i++) take(id); // two from the allowance, one extra
    db.changeExtraCredits(id, 4);

    at(LAST_MS_OF_DECEMBER);
    expect(state(id)).toEqual({ used: 2, extra: 4, month: '2026-12' });

    at(FIRST_MS_OF_JANUARY);
    expect(state(id)).toEqual({ used: 0, extra: 4, month: '2027-01' });
    take(id);
    expect(state(id)).toEqual({ used: 1, extra: 4, month: '2027-01' });
  });

  it('lets a blocked shop try on again in the new month, and resets only once', () => {
    at(MID_DECEMBER);
    const id = shop(1);
    take(id);
    expect(reserve(id)).toEqual({ ok: false, error: 'QUOTA_EXHAUSTED' });
    at(new Date('2027-04-10T00:00:00.000Z')); // several months without any activity
    expect(reserve(id).ok).toBe(true);
    expect(reserve(id).ok).toBe(false);
    expect(state(id)).toEqual({ used: 1, extra: 0, month: '2027-04' });
  });

  it("does not add last month's failed try-on to the new allowance, but always returns an extra credit", () => {
    at(MID_DECEMBER);
    const id = shop(1, 1);
    const fromAllowance = take(id);
    const fromExtra = take(id);
    at(FIRST_MS_OF_JANUARY);
    const january = take(id);
    db.finalizeGeneration(fromAllowance.id, 'FAILED');
    expect(state(id)).toEqual({ used: 1, extra: 0, month: '2027-01' });
    db.finalizeGeneration(fromExtra.id, 'FAILED');
    expect(state(id)).toEqual({ used: 1, extra: 1, month: '2027-01' });
    db.finalizeGeneration(january.id, 'FAILED'); // this month's failure is returned as usual
    expect(state(id)).toEqual({ used: 0, extra: 1, month: '2027-01' });
  });

  it('keeps the current count when the month of an existing count is unknown (just after deploying)', () => {
    at(MID_DECEMBER);
    const id = shop(500);
    Object.assign(db.getSubscription(id)!, { tryOnUsed: 300, usagePeriod: '' });
    expect(state(id)).toEqual({ used: 300, extra: 0, month: '2026-12' });
    at(FIRST_MS_OF_JANUARY);
    expect(state(id)).toEqual({ used: 0, extra: 0, month: '2027-01' });
  });

  it('shows the new month in the admin console before the shop makes any try-on', async () => {
    at(MID_DECEMBER);
    const id = shop(5);
    take(id);
    at(FIRST_MS_OF_JANUARY);
    const app = createApp('all');
    const login = await app.inject({
      method: 'POST', url: '/api/v1/admin/auth/login',
      payload: { email: 'admin@vton-platform.io', password: 'Test-Admin-Pass-1' },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/tenants', headers: { Authorization: `Bearer ${JSON.parse(login.body).token}` } });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).find((t: any) => t.id === id).subscription.tryOnUsed).toBe(0);
    await app.close();
  });
});
