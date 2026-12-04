import { beforeEach, describe, expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);
const step = (name: string, result: unknown) => async () => {
  order.push(name);
  if (result instanceof Error) throw result;
  return result;
};
const steps = vi.hoisted(() => ({ catchUp: null as unknown, verification: null as unknown, requests: null as unknown }));
vi.mock('@/lib/deposit', () => ({
  scheduleMissedReleases: () => (steps.catchUp instanceof Error ? step('deposit_catch_up', steps.catchUp)() : step('deposit_catch_up', 2)()),
  releaseDueDeposits: () => step('deposits', 1)(),
}));
vi.mock('@/lib/payments', () => ({ reconcileExpiredHolds: () => step('holds', 0)() }));
vi.mock('@/lib/requests', () => ({ lapseRequests: () => (steps.requests instanceof Error ? step('requests', steps.requests)() : step('requests', 2)()) }));
vi.mock('@/lib/deadlines', () => ({
  enforceVerificationDeadlines: () => (steps.verification instanceof Error ? step('verification_deadlines', steps.verification)() : step('verification_deadlines', { cancelled: 1, alerted: 0, reminded: 2 })()),
  cancelForExpiredPapers: () => step('expired_papers', 1)(),
}));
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
  steps.verification = null;
  steps.requests = null;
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

  it('cancels unverified bookings and bookings with expired papers before it settles cancellations, so they are settled in the same tick', async () => {
    const body = await (await tick()).json();
    expect(order.indexOf('verification_deadlines')).toBeLessThan(order.indexOf('cancellations'));
    expect(order.indexOf('expired_papers')).toBeLessThan(order.indexOf('cancellations'));
    expect(body).toMatchObject({ verification: { cancelled: 1, alerted: 0, reminded: 2 }, expired_papers: 1 });
  });

  it('carries on with the other steps when the verification deadlines fail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    steps.verification = new Error('bookings not loaded: 08006');
    const body = await (await tick()).json();
    expect(body).toMatchObject({ ok: true, verification: { error: true }, expired_papers: 1, cancellations: 1 });
    expect(console.error).toHaveBeenCalledWith('[cron] verification_deadlines failed', 'bookings not loaded: 08006');
    vi.restoreAllMocks();
  });

  it('carries on with the other steps when the catch-up fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    steps.catchUp = new Error('missed deposit releases not scheduled: 08006');
    const body = await (await tick()).json();
    expect(body).toMatchObject({ ok: true, deposit_catch_up: { error: true }, deposits: 1 });
    expect(console.error).toHaveBeenCalledWith('[cron] deposit_catch_up failed', 'missed deposit releases not scheduled: 08006');
    vi.restoreAllMocks();
  });

  it('lapses unanswered requests every tick, before it reconciles the expired holds', async () => {
    const body = await (await tick()).json();
    expect(order.indexOf('requests')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('requests')).toBeLessThan(order.indexOf('holds'));
    expect(body).toMatchObject({ ok: true, requests: 2, holds: 0 });
  });

  it('reconciles the holds even when lapsing the requests fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    steps.requests = new Error('requests not lapsed: 08006');
    const body = await (await tick()).json();
    expect(body).toMatchObject({ ok: true, requests: { error: true }, holds: 0 });
    expect(console.error).toHaveBeenCalledWith('[cron] requests failed', 'requests not lapsed: 08006');
    vi.restoreAllMocks();
  });
});
