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

describe('cancelling a paid booking returns its online deposit', () => {
  // The cancel succeeds; the deposit step answers `scheduled` (or what the test gives).
  function cancelling(scheduled: FakeResult = { data: 'scheduled' }) {
    return answerWith({ customer_email: 'aina@example.test', locale: 'ms' }, (call) => {
      if (call.op === 'rpc' && call.table === 'cancel_booking') return { data: true };
      if (call.op === 'rpc' && call.table === 'schedule_cancelled_deposit_release') return scheduled;
      if (call.table === 'booking_requests' && call.op === 'select') {
        return { data: { id: '44444444-4444-4444-8444-444444444444', booking_id: BOOKING, kind: 'cancellation', status: 'pending' } };
      }
      return undefined;
    });
  }
  const rpcs = (calls: FakeCall[]) => calls.filter((c) => c.op === 'rpc').map((c) => [c.table, c.payload]);

  it('makes the deposit due back now after the admin cancels, and says so in both languages', async () => {
    const fake = cancelling();
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop' }));
    expect(rpcs(fake.calls)).toEqual([
      ['cancel_booking', { p_booking_id: BOOKING, p_reason: 'Car is in the workshop', p_actor: 'admin-1' }],
      ['schedule_cancelled_deposit_release', { p_booking_id: BOOKING, p_actor: 'admin-1' }],
    ]);
    expect(result.ok?.[0]).toMatch(/Deposit yang dibayar online akan dipulangkan kepada penyewa/);
    expect(result.ok?.[1]).toMatch(/The deposit paid online will be returned to the renter/);
    expect(result.ok?.[1]).toMatch(/rental and the service fee are not refunded automatically/);
  });

  it("does the same when the admin approves a renter's cancellation request", async () => {
    const fake = cancelling();
    const result = await decideRequestAction(
      {},
      form({ request_id: '44444444-4444-4444-8444-444444444444', decision: 'approved', response: 'Approved' }),
    );
    expect(rpcs(fake.calls).map(([name]) => name)).toEqual(['cancel_booking', 'schedule_cancelled_deposit_release']);
    expect(result.ok?.[1]).toMatch(/The deposit paid online will be returned to the renter/);
  });

  it('promises no deposit when the booking had none paid online', async () => {
    cancelling({ data: 'skipped' });
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop' }));
    expect(result.ok?.[1]).not.toMatch(/deposit/i);
    expect(result.ok?.[1]).toMatch(/No refund was made automatically/);
  });

  it('keeps the cancellation and says the deposit will follow when scheduling it failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelling({ error: { code: '08006', message: 'connection lost' } });
    const result = await cancelBookingAction({}, form({ reason: 'Car is in the workshop' }));
    expect(result.ok?.[1]).toMatch(/Booking cancelled/);
    expect(result.ok?.[1]).toMatch(/scheduled task will set the deposit/);
  });
});
