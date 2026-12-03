import { beforeEach, describe, expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);
const step = (name: string, result: unknown) => async () => {
  order.push(name);
  if (result instanceof Error) throw result;
  return result;
};
const steps = vi.hoisted(() => ({ catchUp: null as unknown }));
vi.mock('@/lib/deposit', () => ({
  scheduleMissedReleases: () => (steps.catchUp instanceof Error ? step('deposit_catch_up', steps.catchUp)() : step('deposit_catch_up', 2)()),
  releaseDueDeposits: () => step('deposits', 1)(),
}));
vi.mock('@/lib/payments', () => ({ reconcileExpiredHolds: () => step('holds', 0)() }));
vi.mock('@/lib/cancellation', () => ({ settlePendingCancellations: () => step('cancellations', 1)() }));
vi.mock('@/lib/host/ledger', () => ({ recordMissedEarnings: () => step('earnings', 0)() }));
vi.mock('@/lib/host/expiry', () => ({ sendExpiryReminders: () => step('reminders', 0)(), flagExpiredListings: () => step('expired', 0)() }));
vi.mock('@/lib/email/outbox', () => ({ processOutbox: () => step('emails', 0)() }));
vi.mock('@/lib/retention', () => ({ purgeExpiredDocuments: () => step('retention', 0)() }));

process.env.CRON_SECRET = 'a-cron-secret-of-enough-length';
const { POST } = await import('@/app/api/cron/tick/route');
const tick = () => POST(new Request('http://x.test/api/cron/tick', { method: 'POST', headers: { authorization: 'Bearer a-cron-secret-of-enough-length' } }));

beforeEach(() => {
  order.length = 0;
  steps.catchUp = null;
});

describe('the scheduled task', () => {
  it('gives forgotten deposits a release time before returning the deposits that are due, and reports both', async () => {
    const body = await (await tick()).json();
    expect(order.indexOf('deposit_catch_up')).toBeLessThan(order.indexOf('deposits'));
    expect(body).toMatchObject({ ok: true, deposit_catch_up: 2, deposits: 1, earnings: 0 });
  });

  it('finishes unsettled cancellations before the deposit steps, so a deposit they make due goes back in the same tick', async () => {
    const body = await (await tick()).json();
    expect(order.indexOf('cancellations')).toBeLessThan(order.indexOf('deposit_catch_up'));
    expect(body).toMatchObject({ cancellations: 1 });
  });

  it('carries on with the other steps when the catch-up fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    steps.catchUp = new Error('missed deposit releases not scheduled: 08006');
    const body = await (await tick()).json();
    expect(body).toMatchObject({ ok: true, deposit_catch_up: { error: true }, deposits: 1 });
    expect(console.error).toHaveBeenCalledWith('[cron] deposit_catch_up failed', 'missed deposit releases not scheduled: 08006');
    vi.restoreAllMocks();
  });
});
