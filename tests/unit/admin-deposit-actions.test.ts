import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
const releaseDeposit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
  getSessionUser: async () => null,
}));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/deposit', async (original) => ({ ...(await original<typeof import('@/lib/deposit')>()), releaseDeposit }));

const { holdDepositAction, releaseDepositAction } = await import('@/app/admin/bookings/[id]/actions');
const { latestHolds, RELEASE_FAILED_REASON } = await import('@/lib/deposit');

const BOOKING = '33333333-3333-4333-8333-333333333333';
function form(fields: Record<string, string>) {
  const f = new FormData();
  f.set('booking_id', BOOKING);
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}
function answerWith(booking: Record<string, unknown>, answer: (call: FakeCall) => FakeResult | undefined = () => undefined) {
  const fake = fakeSupabase((call) => {
    const special = answer(call);
    if (special) return special;
    if (call.table === 'bookings' && call.op === 'select') return { data: booking };
    if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: BOOKING }] };
    return {};
  });
  state.client = fake.client;
  return fake;
}
const held = { deposit_online: true, deposit_status: 'collected', rental_status: 'returned', status: 'confirmed', deposit_hold: false };

beforeEach(() => vi.clearAllMocks());

describe('holding a deposit', () => {
  it("puts the admin's reason in the audit entry only, never on the booking the renter reads", async () => {
    const fake = answerWith(held);
    const result = await holdDepositAction({}, form({ reason: 'Checking a dent with the host' }));
    expect(result.ok?.[1]).toMatch(/Deposit held/);
    const update = fake.calls.find((c) => c.table === 'bookings' && c.op === 'update');
    expect(update?.payload).toMatchObject({ deposit_hold: true });
    expect(update?.payload).not.toHaveProperty('deposit_hold_reason');
    expect(JSON.stringify(update?.payload)).not.toContain('Checking a dent');
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'deposit.held', bookingId: BOOKING, metadata: { by: 'admin', reason: 'Checking a dent with the host' } }),
    );
  });
});

describe('the latest hold reason, read from the audit log', () => {
  it('takes the newest hold of each booking, with the system reason for a failed release', () => {
    const holds = latestHolds([
      { booking_id: 'b1', action: 'deposit.held', metadata: { by: 'return_problem', reason: 'Dent' }, created_at: '2031-01-01T00:00:00Z' },
      { booking_id: 'b1', action: 'deposit.held', metadata: { by: 'admin', reason: 'Waiting for the workshop quote' }, created_at: '2031-01-02T00:00:00Z' },
      { booking_id: 'b2', action: 'deposit.release_failed', metadata: { code: 'EXCEEDS_PAID', reason: RELEASE_FAILED_REASON }, created_at: '2031-01-01T00:00:00Z' },
      { booking_id: 'b3', action: 'deposit.held', metadata: { by: 'return_problem', reason: null }, created_at: '2031-01-01T00:00:00Z' },
      { booking_id: 'b4', action: 'deposit.released', metadata: {}, created_at: '2031-01-01T00:00:00Z' },
    ]);
    expect(holds.get('b1')).toEqual({ reason: 'Waiting for the workshop quote', by: 'admin', at: '2031-01-02T00:00:00Z', releaseFailed: false });
    expect(holds.get('b2')).toEqual({ reason: RELEASE_FAILED_REASON, by: 'system', at: '2031-01-01T00:00:00Z', releaseFailed: true });
    expect(holds.get('b3')?.reason).toBeNull();
    expect(holds.has('b4')).toBe(false);
  });
});

describe('returning a deposit now', () => {
  it('clears the hold without writing any reason to the booking', async () => {
    releaseDeposit.mockResolvedValue({ kind: 'transfer', amountSen: 50000 });
    const fake = answerWith({ ...held, deposit_hold: true });
    const result = await releaseDepositAction({}, form({}));
    expect(result.ok?.[1]).toMatch(/refund queue/);
    const update = fake.calls.find((c) => c.table === 'bookings' && c.op === 'update');
    expect(update?.payload).toMatchObject({ deposit_hold: false, deposit_release_at: expect.any(String) });
    expect(update?.payload).not.toHaveProperty('deposit_hold_reason');
    expect(update && hasFilter(update, 'eq', 'deposit_status', 'collected')).toBe(true);
  });

  it('refuses a booking whose car is still out', async () => {
    answerWith({ ...held, rental_status: 'picked_up' });
    const result = await releaseDepositAction({}, form({}));
    expect(result.error?.[1]).toMatch(/not been returned/);
    expect(releaseDeposit).not.toHaveBeenCalled();
  });
});
