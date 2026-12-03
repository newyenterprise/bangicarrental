import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PRESETS, type CancellationOutcome, type CancellationPolicy } from '@/lib/cancellation-rules';
import type { RefundResult } from '@/lib/refunds';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const issueRefund = vi.hoisted(() => vi.fn());
const returnDepositAfterCancel = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
const enqueueEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('@/lib/deposit', () => ({ returnDepositAfterCancel }));
vi.mock('@/lib/refunds', async (original) => ({ ...(await original<typeof import('@/lib/refunds')>()), issueRefund }));

const { cancelBooking, settleCancellation, settlePendingCancellations } = await import('@/lib/cancellation');

const moderate: CancellationPolicy = { preset: 'moderate', tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 };
const hoursFromNow = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

type Row = {
  id: string;
  status: string;
  rental_status: string;
  host_id: string;
  starts_at: string;
  rental_total_sen: number;
  service_fee_sen: number;
  deposit_sen: number;
  deposit_online: boolean;
  deposit_status: string;
  deposit_release_at: string | null;
  commission_pct: number;
  cancellation_policy: CancellationPolicy | null;
  cancellation_outcome: CancellationOutcome | null;
  cancellation_settled_at: string | null;
  cancellation_reason: string | null;
  locale: string;
  customer_email: string;
};
type RefundRow = { purpose: string; amount_sen: number; status: string };

let booking: Row;
let refunds: RefundRow[];
let paid: boolean;
let business: boolean;
let presets: unknown;
let calls: FakeCall[];
let markResult: FakeResult | null;
/** An RPC that answers with an error. */
let failing: string | null;

function setup() {
  const fake = fakeSupabase((call: FakeCall): FakeResult => {
    if (call.table === 'bookings' && call.op === 'select' && hasFilter(call, 'eq', 'id')) return { data: { ...booking } };
    if (call.table === 'bookings' && call.op === 'select') {
      // cancelled, with an outcome, not settled
      const listed = booking.status === 'cancelled' && booking.cancellation_outcome && !booking.cancellation_settled_at;
      return { data: listed ? [{ id: booking.id }] : [] };
    }
    if (call.table === 'bookings' && call.op === 'update') {
      if (booking.cancellation_settled_at) return { data: [] };
      booking.cancellation_settled_at = (call.payload as { cancellation_settled_at: string }).cancellation_settled_at;
      return { data: [{ id: booking.id }] };
    }
    if (call.table === 'refunds') return { data: refunds };
    if (call.table === 'deposit_transactions') return { data: [] };
    if (call.table === 'hosts') return { data: { is_business: business, user_id: 'host-user' } };
    if (call.table === 'profiles') return { data: { locale: 'en' } };
    if (call.table === 'app_settings') return { data: { cancellation_presets: presets, host_cancel_penalty_sen: 5000 } };
    if (call.table === 'payments') return { data: paid ? [{ id: 'pay-1' }] : [] };
    if (call.table === 'mark_booking_cancelled') {
      if (markResult) return markResult;
      if (booking.status === 'cancelled') return { data: false };
      const args = call.payload as { p_outcome: CancellationOutcome; p_reason: string };
      Object.assign(booking, { status: 'cancelled', cancellation_outcome: args.p_outcome, cancellation_reason: args.p_reason, cancellation_settled_at: null });
      return { data: true };
    }
    if (call.op === 'rpc' && call.table === failing) return { error: { message: 'connection lost', code: '08006' } };
    if (call.table === 'record_cancellation_earning') return { data: 'recorded' };
    if (call.table === 'record_host_ledger_entry') return { data: 'recorded' };
    return {};
  });
  state.client = fake.client;
  calls = fake.calls;
}

const rpcs = (name: string) => calls.filter((c) => c.op === 'rpc' && c.table === name);
const settledUpdates = () => calls.filter((c) => c.table === 'bookings' && c.op === 'update');
const refundOk = (): RefundResult => ({ ok: true, duplicate: false, status: 'pending', byTransfer: true });

beforeEach(() => {
  booking = {
    id: 'b1',
    status: 'confirmed',
    rental_status: 'not_started',
    host_id: 'h1',
    starts_at: hoursFromNow(10),
    rental_total_sen: 24000,
    service_fee_sen: 1200,
    deposit_sen: 20000,
    deposit_online: true,
    deposit_status: 'collected',
    deposit_release_at: null,
    commission_pct: 10,
    cancellation_policy: moderate,
    cancellation_outcome: null,
    cancellation_settled_at: null,
    cancellation_reason: null,
    locale: 'ms',
    customer_email: 'renter@example.test',
  };
  refunds = [];
  paid = true;
  business = false;
  presets = DEFAULT_PRESETS;
  markResult = null;
  failing = null;
  issueRefund.mockReset().mockImplementation(async (input: { purpose: string; amountSen: number }) => {
    refunds.push({ purpose: input.purpose, amount_sen: input.amountSen, status: 'pending' });
    return refundOk();
  });
  returnDepositAfterCancel.mockReset().mockResolvedValue('due');
  audit.mockReset();
  enqueueEmail.mockReset();
  setup();
});

const renter = { id: 'u-renter', email: 'renter@example.test', role: 'renter' as const };

describe('cancelBooking', () => {
  it('refunds half the rental to a renter who cancels late, keeps the fee, returns the deposit and pays the host the rest less commission', async () => {
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'Plans changed', actor: renter });
    expect(result).toEqual({
      ok: true,
      outcome: {
        by: 'renter', refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, depositRefundSen: 20000,
        keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800, hostPenaltySen: 0,
      },
    });
    expect(rpcs('mark_booking_cancelled')[0].payload).toMatchObject({ p_booking_id: 'b1', p_by: 'renter', p_reason: 'Plans changed', p_actor: 'u-renter' });
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'b1', purpose: 'rental', amountSen: 12000, idempotencyKey: 'cancel:b1:rental', actor: null }));
    expect(returnDepositAfterCancel).toHaveBeenCalledWith('b1', null);
    expect(rpcs('record_cancellation_earning')[0].payload).toEqual({ p_booking_id: 'b1', p_amount_sen: 10800 });
    expect(rpcs('record_host_ledger_entry')).toHaveLength(0);
    expect(booking.cancellation_settled_at).not.toBeNull();
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'booking_cancelled:b1', to: 'renter@example.test', locale: 'ms', template: 'booking_cancelled' }));
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'host_booking_cancelled:b1', to: 'host', locale: 'en', template: 'host_booking_cancelled' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actor: renter, action: 'cancellation.recorded', bookingId: 'b1' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'cancellation.settled', bookingId: 'b1' }));
  });

  it('refunds everything when the host cancels and charges the penalty under its own key', async () => {
    const result = await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'Car broke down', actor: renter });
    expect(result).toMatchObject({ ok: true, outcome: { refundPct: 100, hostEarningSen: 0, hostPenaltySen: 5000 } });
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 24000, idempotencyKey: 'cancel:b1:rental' }));
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'service_fee', amountSen: 1200, idempotencyKey: 'cancel:b1:service_fee' }));
    expect(rpcs('record_cancellation_earning')).toHaveLength(0);
    expect(rpcs('record_host_ledger_entry')[0].payload).toEqual({
      p_host_id: 'h1', p_booking_id: 'b1', p_kind: 'penalty', p_amount_sen: -5000, p_note: expect.any(String), p_idempotency_key: 'cancel:b1:penalty', p_actor: null,
    });
    expect(booking.cancellation_settled_at).not.toBeNull();
  });

  it('charges no penalty to the business host', async () => {
    business = true;
    const result = await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'x', actor: null });
    expect(result).toMatchObject({ ok: true, outcome: { hostPenaltySen: 0 } });
    expect(rpcs('record_host_ledger_entry')).toHaveLength(0);
  });

  it('settles a booking that was never paid at once, with nothing to give back or keep', async () => {
    paid = false;
    booking.status = 'pending_payment';
    const result = await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'x', actor: null });
    expect(result).toEqual({
      ok: true,
      outcome: {
        by: 'host', refundPct: 100, rentalRefundSen: 0, serviceFeeRefundSen: 0, depositRefundSen: 0,
        keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0,
      },
    });
    expect(issueRefund).not.toHaveBeenCalled();
    expect(returnDepositAfterCancel).not.toHaveBeenCalled();
    expect(rpcs('record_cancellation_earning')).toHaveLength(0);
    expect(rpcs('record_host_ledger_entry')).toHaveLength(0);
    expect(booking.cancellation_settled_at).not.toBeNull();
  });

  it('gives a second call for the same booking not_cancellable, and changes nothing more', async () => {
    expect(await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter })).toMatchObject({ ok: true });
    issueRefund.mockClear();
    expect(await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter })).toEqual({ ok: false, code: 'not_cancellable' });
    expect(rpcs('mark_booking_cancelled')).toHaveLength(1);
    expect(issueRefund).not.toHaveBeenCalled();
  });

  it('refuses a booking already picked up, or one another request cancelled first', async () => {
    booking.rental_status = 'picked_up';
    expect(await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'x', actor: null })).toEqual({ ok: false, code: 'not_cancellable' });
    expect(rpcs('mark_booking_cancelled')).toHaveLength(0);
    booking.rental_status = 'not_started';
    markResult = { data: false };
    expect(await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'x', actor: null })).toEqual({ ok: false, code: 'not_cancellable' });
    expect(issueRefund).not.toHaveBeenCalled();
  });

  it('fails without settling anything when the cancellation itself is refused (a payment landed meanwhile)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    markResult = { error: { message: 'OUTCOME_STALE', code: 'P0001' } };
    expect(await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter })).toEqual({ ok: false, code: 'failed' });
    expect(issueRefund).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('applies the moderate rule from the settings to a booking made before rules existed', async () => {
    booking.cancellation_policy = null;
    presets = { ...DEFAULT_PRESETS, moderate: { tiers: [{ hours_before: 48, refund_pct: 100 }], after_pct: 30 } };
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter });
    expect(result).toMatchObject({ ok: true, outcome: { refundPct: 30, rentalRefundSen: 7200 } });
  });
});

describe('settleCancellation', () => {
  const cancelledWith = (outcome: Partial<CancellationOutcome>) => {
    booking.status = 'cancelled';
    booking.cancellation_outcome = {
      by: 'renter', refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000,
      keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0, ...outcome,
    };
  };

  it("caps the automatic rental refund by the admin's earlier RM100 refund of the rental", async () => {
    refunds = [{ purpose: 'rental', amount_sen: 10000, status: 'succeeded' }];
    cancelledWith({});
    expect(await settleCancellation('b1')).toBe(true);
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 14000, idempotencyKey: 'cancel:b1:rental' }));
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'service_fee', amountSen: 1200 }));
  });

  it('counts an earlier refund of the rental towards a partial refund, so the renter never gets back more than the rule gives', async () => {
    refunds = [{ purpose: 'rental', amount_sen: 10000, status: 'succeeded' }];
    cancelledWith({ refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800 });
    expect(await settleCancellation('b1')).toBe(true);
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 2000 }));
    // A refund the admin cancelled (failed) does not count.
    issueRefund.mockClear();
    refunds = [{ purpose: 'rental', amount_sen: 10000, status: 'failed' }];
    booking.cancellation_settled_at = null;
    expect(await settleCancellation('b1')).toBe(true);
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 12000 }));
  });

  it('runs again after a failed deposit step and only redoes that step', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelledWith({ refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800 });
    returnDepositAfterCancel.mockResolvedValueOnce('failed');
    expect(await settleCancellation('b1')).toBe(false);
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(settledUpdates()).toHaveLength(0);
    expect(booking.cancellation_settled_at).toBeNull();
    expect(enqueueEmail).not.toHaveBeenCalled();

    issueRefund.mockClear();
    expect(await settleCancellation('b1')).toBe(true);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(returnDepositAfterCancel).toHaveBeenCalledTimes(2);
    expect(booking.cancellation_settled_at).not.toBeNull();
    expect(enqueueEmail).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it('leaves a deposit release already under way alone', async () => {
    cancelledWith({});
    booking.deposit_release_at = hoursFromNow(-1);
    expect(await settleCancellation('b1')).toBe(true);
    booking.deposit_release_at = null;
    booking.cancellation_settled_at = null;
    refunds = [{ purpose: 'deposit', amount_sen: 20000, status: 'failed' }];
    expect(await settleCancellation('b1')).toBe(true);
    expect(returnDepositAfterCancel).not.toHaveBeenCalled();
  });

  it('counts a refund waiting for a bank transfer as done, but leaves the booking unsettled when a refund fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelledWith({});
    issueRefund.mockResolvedValueOnce({ ok: false, code: 'PROVIDER_FAILED' } satisfies RefundResult);
    expect(await settleCancellation('b1')).toBe(false);
    expect(booking.cancellation_settled_at).toBeNull();
    // The other steps were still tried.
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'service_fee' }));
    expect(returnDepositAfterCancel).toHaveBeenCalled();

    // Asked again under the same key, a refund row that failed comes back failed: still unsettled.
    issueRefund.mockResolvedValueOnce({ ok: true, duplicate: true, status: 'failed' } satisfies RefundResult);
    expect(await settleCancellation('b1')).toBe(false);
    expect(issueRefund).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'rental', idempotencyKey: 'cancel:b1:rental' }));
    vi.restoreAllMocks();
  });

  it('leaves the booking unsettled when the earning or the penalty is not recorded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelledWith({ refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800 });
    failing = 'record_cancellation_earning';
    expect(await settleCancellation('b1')).toBe(false);
    expect(booking.cancellation_settled_at).toBeNull();

    cancelledWith({ hostPenaltySen: 5000 });
    failing = 'record_host_ledger_entry';
    expect(await settleCancellation('b1')).toBe(false);
    expect(booking.cancellation_settled_at).toBeNull();
    failing = null;
    expect(await settleCancellation('b1')).toBe(true);
    vi.restoreAllMocks();
  });

  it('does nothing more for a booking already settled, and nothing for one not cancelled', async () => {
    cancelledWith({});
    booking.cancellation_settled_at = hoursFromNow(-1);
    expect(await settleCancellation('b1')).toBe(true);
    booking.status = 'confirmed';
    booking.cancellation_settled_at = null;
    expect(await settleCancellation('b1')).toBe(false);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(returnDepositAfterCancel).not.toHaveBeenCalled();
  });
});

describe('settlePendingCancellations', () => {
  it('lists cancelled bookings with an outcome and not settled, and settles them', async () => {
    booking.status = 'cancelled';
    booking.cancellation_outcome = {
      by: 'admin_full', refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000,
      keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0,
    };
    expect(await settlePendingCancellations()).toBe(1);
    const list = calls.find((c) => c.table === 'bookings' && c.op === 'select' && !hasFilter(c, 'eq', 'id'))!;
    expect(hasFilter(list, 'eq', 'status', 'cancelled')).toBe(true);
    expect(hasFilter(list, 'not', 'cancellation_outcome', 'is.null')).toBe(true);
    expect(hasFilter(list, 'is', 'cancellation_settled_at', null)).toBe(true);
    expect(hasFilter(list, 'lt', 'cancelled_at')).toBe(true);
    expect(await settlePendingCancellations()).toBe(0);
    expect(issueRefund).toHaveBeenCalledTimes(2);
  });
});
