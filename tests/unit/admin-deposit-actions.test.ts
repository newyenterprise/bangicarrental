import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
const releaseDeposit = vi.hoisted(() => vi.fn());
const cancelBooking = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
  getSessionUser: async () => null,
}));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/cancellation', () => ({ cancelBooking }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/deposit', async (original) => ({ ...(await original<typeof import('@/lib/deposit')>()), releaseDeposit }));
vi.mock('@/lib/admin/data', () => ({
  loadBooking: async () => ({ booking: { vehicle_id: 'v1', customer_email: 'aina@example.test', locale: 'ms' }, vehicle: null }),
  findConflicts: async () => [],
  describeConflicts: () => ['', ''],
}));

const { cancelBookingAction, decideRequestAction, holdDepositAction, releaseDepositAction } = await import('@/app/admin/bookings/[id]/actions');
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

  it('returns the deposit of a cancelled booking, whose car never went out', async () => {
    releaseDeposit.mockResolvedValue({ kind: 'card', amountSen: 50000 });
    answerWith({ ...held, status: 'cancelled', rental_status: 'not_started' });
    const result = await releaseDepositAction({}, form({}));
    expect(result.ok?.[1]).toMatch(/returned to the renter's card/);
    expect(releaseDeposit).toHaveBeenCalledWith(BOOKING, expect.objectContaining({ id: 'admin-1' }));
  });

  it('refuses a booking whose car is still out', async () => {
    answerWith({ ...held, rental_status: 'picked_up' });
    const result = await releaseDepositAction({}, form({}));
    expect(result.error?.[1]).toMatch(/not been returned/);
    expect(releaseDeposit).not.toHaveBeenCalled();
  });
});

describe('cancelling a booking asks for the rule to apply, then settles it', () => {
  const REQUEST = '44444444-4444-4444-8444-444444444444';
  const done = (extra: Record<string, unknown> = {}) => ({
    ok: true as const,
    outcome: {},
    refunds: { rentalSen: 10000, serviceFeeSen: 0, depositSen: 30000, totalSen: 40000 },
    method: 'card' as const,
    settled: true,
    ...extra,
  });
  function cancelling() {
    return answerWith({ customer_email: 'aina@example.test', locale: 'ms' }, (call) => {
      if (call.table === 'booking_requests' && call.op === 'select') return { data: { id: REQUEST, booking_id: BOOKING, kind: 'cancellation', status: 'pending' } };
      return undefined;
    });
  }

  it('cancels under the rule the admin chose and tells them what goes back, in both languages', async () => {
    cancelling();
    cancelBooking.mockResolvedValue(done());
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop', choice: 'admin_policy' }));
    expect(cancelBooking).toHaveBeenCalledWith({ bookingId: BOOKING, by: 'admin_policy', reason: 'Car is in the workshop', actor: expect.objectContaining({ id: 'admin-1' }) });
    expect(result.ok?.[0]).toMatch(/Bayaran balik: sewa RM100, caj perkhidmatan RM0, deposit RM300 \(jumlah RM400\)/);
    expect(result.ok?.[1]).toMatch(/Refund: rental RM100, service fee RM0, deposit RM300 \(total RM400\)/);
  });

  it('refunds everything when the admin chose a full refund', async () => {
    cancelling();
    cancelBooking.mockResolvedValue(done());
    await cancelBookingAction({}, form({ reason: 'Car is in the workshop', choice: 'admin_full' }));
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ by: 'admin_full' }));
  });

  it('refuses without a choice, or with any other value, and cancels nothing', async () => {
    cancelling();
    for (const fields of [{}, { choice: '' }, { choice: 'renter' }, { choice: 'host' }] as Record<string, string>[]) {
      const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop', ...fields }));
      expect(result.error?.[1]).toMatch(/Choose how to cancel/);
    }
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('says the money is still being settled when the settlement stopped half way, and names the bank transfer queue', async () => {
    cancelling();
    cancelBooking.mockResolvedValue(done({ settled: false, method: 'transfer' }));
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop', choice: 'admin_policy' }));
    expect(result.ok?.[1]).toMatch(/Refunds by bank transfer wait in the Refunds queue/);
    expect(result.ok?.[1]).toMatch(/scheduled task will finish it/);
  });

  it('says no refund is due when nothing goes back', async () => {
    cancelling();
    cancelBooking.mockResolvedValue(done({ refunds: { rentalSen: 0, serviceFeeSen: 0, depositSen: 0, totalSen: 0 } }));
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop', choice: 'admin_policy' }));
    expect(result.ok?.[1]).toMatch(/No refund is due/);
  });

  it('refuses a booking that cannot be cancelled any more', async () => {
    cancelling();
    cancelBooking.mockResolvedValue({ ok: false, code: 'not_cancellable' });
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop', choice: 'admin_policy' }));
    expect(result.error?.[1]).toMatch(/cannot be cancelled/);
  });

  it("approving a renter's old cancellation request needs the same choice, then cancels the same way", async () => {
    cancelling();
    const missing = await decideRequestAction({}, form({ request_id: REQUEST, decision: 'approved', response: 'Approved' }));
    expect(missing.error?.[1]).toMatch(/Choose how to cancel/);
    expect(cancelBooking).not.toHaveBeenCalled();

    cancelBooking.mockResolvedValue(done());
    const result = await decideRequestAction({}, form({ request_id: REQUEST, decision: 'approved', response: 'Approved', choice: 'admin_full' }));
    expect(cancelBooking).toHaveBeenCalledWith({ bookingId: BOOKING, by: 'admin_full', reason: 'Approved', actor: expect.objectContaining({ id: 'admin-1' }) });
    expect(result.ok?.[1]).toMatch(/Booking cancelled and the renter told/);
    expect(result.ok?.[1]).toMatch(/total RM400/);
  });

  it('needs no choice to decline a cancellation request', async () => {
    const fake = cancelling();
    const result = await decideRequestAction({}, form({ request_id: REQUEST, decision: 'declined', response: 'Please keep the booking' }));
    expect(result.ok?.[1]).toMatch(/declined/);
    expect(cancelBooking).not.toHaveBeenCalled();
    expect(fake.calls.some((c) => c.table === 'booking_requests' && c.op === 'update')).toBe(true);
  });
});
