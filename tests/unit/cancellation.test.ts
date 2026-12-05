import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const { cancelBooking, previewCancellation, settleCancellation, settlePendingCancellations } = await import('@/lib/cancellation');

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
  pickup_fee_sen: number;
  return_fee_sen: number;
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
/** Who took the payment: stripe refunds to the card, anything else waits for a bank transfer. */
let provider: string;
let business: boolean;
let presets: unknown;
let calls: FakeCall[];
let markResult: FakeResult | null;
/** An RPC that answers with an error. */
let failing: string | null;
/** Bookings the scheduled task's list returns before b1 (older ones). */
let alsoListed: string[];

function setup() {
  const fake = fakeSupabase((call: FakeCall): FakeResult => {
    if (call.table === 'bookings' && call.op === 'select' && hasFilter(call, 'eq', 'id', 'broken')) throw new Error('connection reset');
    if (call.table === 'bookings' && call.op === 'select' && hasFilter(call, 'eq', 'id')) return { data: { ...booking } };
    if (call.table === 'bookings' && call.op === 'select') {
      // cancelled, with an outcome, not settled
      const listed = booking.status === 'cancelled' && booking.cancellation_outcome && !booking.cancellation_settled_at;
      return { data: [...alsoListed.map((id) => ({ id })), ...(listed ? [{ id: booking.id }] : [])] };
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
    if (call.table === 'payments') return { data: paid ? [{ id: 'pay-1', provider }] : [] };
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
    pickup_fee_sen: 0,
    return_fee_sen: 0,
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
  provider = 'stripe';
  business = false;
  presets = DEFAULT_PRESETS;
  markResult = null;
  failing = null;
  alsoListed = [];
  issueRefund.mockReset().mockImplementation(async (input: { purpose: string; amountSen: number }) => {
    refunds.push({ purpose: input.purpose, amount_sen: input.amountSen, status: 'pending' });
    return refundOk();
  });
  returnDepositAfterCancel.mockReset().mockResolvedValue('due');
  audit.mockReset();
  enqueueEmail.mockReset();
  setup();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const renter = { id: 'u-renter', email: 'renter@example.test', role: 'renter' as const };

describe('cancelBooking', () => {
  it('refunds half the rental to a renter who cancels late, keeps the fee, returns the deposit and pays the host the rest less commission', async () => {
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'Plans changed', actor: renter });
    expect(result).toEqual({
      ok: true,
      outcome: {
        by: 'renter', refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, depositRefundSen: 20000, deliveryRefundSen: 0,
        keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800, hostPenaltySen: 0,
      },
      refunds: { rentalSen: 12000, serviceFeeSen: 0, depositSen: 20000, totalSen: 32000 },
      method: 'card',
      settled: true,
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

  it('tells the renter and the host as soon as it is cancelled, even when the settlement stops half way', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issueRefund.mockResolvedValue({ ok: false, code: 'PROVIDER_FAILED' } satisfies RefundResult);
    expect(await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'Car broke down', actor: renter })).toMatchObject({ ok: true, settled: false });
    expect(booking.cancellation_settled_at).toBeNull();
    expect(enqueueEmail.mock.calls.map(([e]) => e.dedupeKey)).toEqual(['booking_cancelled:b1', 'host_booking_cancelled:b1', 'admin_cancellation_unsettled:b1']);
    // Both refunds were refused by the provider: the admin's email says they are not tried again.
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ template: 'admin_cancellation_unsettled', data: { steps: ['rental', 'service_fee'], refunds_failed: ['rental', 'service_fee'] } }),
    );
  });

  it('still tells the business’s host (the admin) when its own car’s booking is cancelled, without the earning or penalty', async () => {
    business = true;
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'Plans changed', actor: renter });
    expect(result).toMatchObject({ ok: true, settled: true });
    expect(enqueueEmail.mock.calls.map(([e]) => e.template)).toEqual(['booking_cancelled', 'host_booking_cancelled']);
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: 'host_booking_cancelled:b1', to: 'host', template: 'host_booking_cancelled', data: { by: 'renter', host_is_business: true } }),
    );
  });

  it('tells a community host what they earn from the cancellation', async () => {
    await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'Plans changed', actor: renter });
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ template: 'host_booking_cancelled', data: { by: 'renter', host_earning_sen: 10800, host_penalty_sen: 0 } }),
    );
  });

  it('marks only the refunds the provider refused as not tried again, not a refund that failed for another reason', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issueRefund.mockResolvedValueOnce({ ok: false, code: 'NOT_REFUNDABLE' } satisfies RefundResult).mockResolvedValueOnce({ ok: true, duplicate: true, status: 'failed' } satisfies RefundResult);
    expect(await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'Car broke down', actor: renter })).toMatchObject({ ok: true, settled: false });
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ template: 'admin_cancellation_unsettled', data: { steps: ['rental', 'service_fee'], refunds_failed: ['service_fee'] } }),
    );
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
    // A booking the admin made by hand, confirmed and not paid yet.
    paid = false;
    const result = await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'x', actor: null });
    expect(result).toEqual({
      ok: true,
      outcome: {
        by: 'host', refundPct: 100, rentalRefundSen: 0, serviceFeeRefundSen: 0, depositRefundSen: 0, deliveryRefundSen: 0,
        keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0,
      },
      refunds: { rentalSen: 0, serviceFeeSen: 0, depositSen: 0, totalSen: 0 },
      method: 'transfer',
      settled: true,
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

  it('refuses anything not confirmed: an unpaid hold or request, an expired one, before the database is asked', async () => {
    for (const status of ['pending_payment', 'expired', 'cancelled']) {
      booking.status = status;
      expect(await cancelBooking({ bookingId: 'b1', by: 'admin_full', reason: 'x', actor: null }), status).toEqual({ ok: false, code: 'not_cancellable' });
      expect(await previewCancellation('b1', 'admin_full'), status).toEqual({ ok: false, code: 'not_cancellable' });
    }
    expect(rpcs('mark_booking_cancelled')).toHaveLength(0);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('fails without settling anything when the cancellation itself is refused (a payment landed meanwhile)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    markResult = { error: { message: 'OUTCOME_STALE', code: 'P0001' } };
    expect(await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter })).toEqual({ ok: false, code: 'failed' });
    expect(issueRefund).not.toHaveBeenCalled();
  });

  it('applies the moderate rule from the settings to a booking made before rules existed', async () => {
    booking.cancellation_policy = null;
    presets = { ...DEFAULT_PRESETS, moderate: { tiers: [{ hours_before: 48, refund_pct: 100 }], after_pct: 30 } };
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter });
    expect(result).toMatchObject({ ok: true, outcome: { refundPct: 30, rentalRefundSen: 7200 } });
  });
});

describe('previewCancellation', () => {
  it('shows a late renter half the rental, no service fee and the whole deposit, and writes nothing', async () => {
    const preview = await previewCancellation('b1', 'renter');
    expect(preview).toMatchObject({
      ok: true,
      policy: moderate,
      outcome: { refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, depositRefundSen: 20000 },
      refunds: { rentalSen: 12000, serviceFeeSen: 0, depositSen: 20000, totalSen: 32000 },
      method: 'card',
    });
    expect(rpcs('mark_booking_cancelled')).toHaveLength(0);
    expect(issueRefund).not.toHaveBeenCalled();
  });

  it('gives the service fee back only with the full refund an admin may choose', async () => {
    expect(await previewCancellation('b1', 'admin_full')).toMatchObject({ refunds: { rentalSen: 24000, serviceFeeSen: 1200, depositSen: 20000, totalSen: 45200 } });
    expect(await previewCancellation('b1', 'admin_policy')).toMatchObject({ refunds: { rentalSen: 12000, serviceFeeSen: 0, totalSen: 32000 } });
  });

  it('refunds the whole rental and the fee a week ahead under the moderate rule', async () => {
    booking.starts_at = hoursFromNow(24 * 7);
    expect(await previewCancellation('b1', 'renter')).toMatchObject({ refunds: { rentalSen: 24000, serviceFeeSen: 1200, depositSen: 20000, totalSen: 45200 } });
  });

  it('counts an earlier refund towards the outcome, so each line is capped by what is still refundable', async () => {
    refunds = [
      { purpose: 'rental', amount_sen: 10000, status: 'succeeded' },
      { purpose: 'service_fee', amount_sen: 1200, status: 'pending' },
      { purpose: 'deposit', amount_sen: 5000, status: 'failed' },
    ];
    // Full refund: RM240 less the RM100 already refunded; the fee is already refunded; a failed refund counts for nothing.
    expect(await previewCancellation('b1', 'admin_full')).toMatchObject({ refunds: { rentalSen: 14000, serviceFeeSen: 0, depositSen: 20000, totalSen: 34000 } });
    // Half the rental is RM120, of which RM100 was already refunded.
    expect(await previewCancellation('b1', 'renter')).toMatchObject({ refunds: { rentalSen: 2000, serviceFeeSen: 0, depositSen: 20000, totalSen: 22000 } });
  });

  it('is the same amounts that cancelBooking returns and puts in the renter’s email', async () => {
    refunds = [{ purpose: 'rental', amount_sen: 10000, status: 'succeeded' }];
    provider = 'billplz';
    const preview = await previewCancellation('b1', 'admin_full');
    const result = await cancelBooking({ bookingId: 'b1', by: 'admin_full', reason: 'Car is in the workshop', actor: { id: 'admin-1', email: 'a@example.test', role: 'admin' } });
    expect(result).toMatchObject({ ok: true, refunds: (preview as { refunds: unknown }).refunds, method: 'transfer' });
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        template: 'booking_cancelled',
        data: expect.objectContaining({
          by: 'admin_full',
          refund: { rental_sen: 14000, service_fee_sen: 1200, deposit_sen: 20000, total_sen: 35200 },
          method: 'transfer',
        }),
      }),
    );
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 14000 }));
  });

  it('gives a booking never paid nothing back, and a deposit taken at pickup is no deposit to give back', async () => {
    paid = false;
    expect(await previewCancellation('b1', 'admin_full')).toMatchObject({ refunds: { totalSen: 0 } });
    paid = true;
    booking.deposit_online = false;
    expect(await previewCancellation('b1', 'admin_full')).toMatchObject({ refunds: { rentalSen: 24000, serviceFeeSen: 1200, depositSen: 0, totalSen: 25200 } });
  });

  it('falls back to the moderate rule for a booking made before rules existed', async () => {
    booking.cancellation_policy = null;
    expect(await previewCancellation('b1', 'renter')).toMatchObject({ policy: { preset: 'moderate' }, outcome: { refundPct: 50 } });
  });

  it('refuses a booking that is cancelled or picked up', async () => {
    booking.rental_status = 'picked_up';
    expect(await previewCancellation('b1', 'renter')).toEqual({ ok: false, code: 'not_cancellable' });
    booking.rental_status = 'not_started';
    booking.status = 'cancelled';
    expect(await previewCancellation('b1', 'renter')).toEqual({ ok: false, code: 'not_cancellable' });
  });
});

describe('settleCancellation', () => {
  const cancelledWith = (outcome: Partial<CancellationOutcome>) => {
    booking.status = 'cancelled';
    booking.cancellation_outcome = {
      by: 'renter', refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000, deliveryRefundSen: 0,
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
    // The admin is told which step failed; the renter and host were told when it was cancelled.
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(enqueueEmail).toHaveBeenCalledWith({
      dedupeKey: 'admin_cancellation_unsettled:b1', to: 'admin', locale: 'ms', template: 'admin_cancellation_unsettled', bookingId: 'b1', data: { steps: ['deposit'] },
    });

    issueRefund.mockClear();
    enqueueEmail.mockClear();
    expect(await settleCancellation('b1')).toBe(true);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(returnDepositAfterCancel).toHaveBeenCalledTimes(2);
    expect(booking.cancellation_settled_at).not.toBeNull();
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('never credits the host money already refunded to the renter', async () => {
    // The admin refunded 20000 of the 24000 rental by hand; the renter then cancels late (50%).
    refunds = [{ purpose: 'rental', amount_sen: 20000, status: 'succeeded' }];
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter });
    expect(result).toMatchObject({ ok: true, outcome: { refundPct: 50, hostEarningSen: 10800 } });
    // Nothing more goes back (20000 already exceeds the 12000 due), and the host earns 4000 kept less 10%.
    expect(issueRefund).not.toHaveBeenCalled();
    expect(rpcs('record_cancellation_earning')[0].payload).toEqual({ p_booking_id: 'b1', p_amount_sen: 3600 });
    expect(booking.cancellation_settled_at).not.toBeNull();
  });

  it('leaves the earning for a later run while the rental refund has failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelledWith({ refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800 });
    issueRefund.mockResolvedValueOnce({ ok: false, code: 'PROVIDER_FAILED' } satisfies RefundResult);
    expect(await settleCancellation('b1')).toBe(false);
    expect(rpcs('record_cancellation_earning')).toHaveLength(0);
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ template: 'admin_cancellation_unsettled', data: { steps: ['rental', 'earning'], refunds_failed: ['rental'] } }));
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
  it('lists cancelled bookings with an outcome and not settled, oldest first, and settles them', async () => {
    booking.status = 'cancelled';
    booking.cancellation_outcome = {
      by: 'admin_full', refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000, deliveryRefundSen: 0,
      keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0,
    };
    expect(await settlePendingCancellations()).toBe(1);
    const list = calls.find((c) => c.table === 'bookings' && c.op === 'select' && !hasFilter(c, 'eq', 'id'))!;
    expect(hasFilter(list, 'eq', 'status', 'cancelled')).toBe(true);
    expect(hasFilter(list, 'not', 'cancellation_outcome', 'is.null')).toBe(true);
    expect(hasFilter(list, 'is', 'cancellation_settled_at', null)).toBe(true);
    expect(hasFilter(list, 'lt', 'cancelled_at')).toBe(true);
    expect(hasFilter(list, 'order', 'cancelled_at', 'asc')).toBe(true);
    expect(await settlePendingCancellations()).toBe(0);
    expect(issueRefund).toHaveBeenCalledTimes(2);
  });

  it('carries on with the rest of the batch when one booking cannot be settled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    booking.status = 'cancelled';
    booking.cancellation_outcome = {
      by: 'admin_full', refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000, deliveryRefundSen: 0,
      keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0,
    };
    // An older booking whose read throws comes first in the list.
    alsoListed = ['broken'];
    expect(await settlePendingCancellations()).toBe(1);
    expect(booking.cancellation_settled_at).not.toBeNull();
    expect(console.error).toHaveBeenCalledWith('[cancellation] settlement failed', 'broken', 'connection reset');
  });
});

describe('delivery fees', () => {
  /** Review Focus 3: a KLIA pickup (RM50) and an address return (RM29.50) on a RM300 rental. */
  const withDelivery = (startsInHours: number) => {
    booking.rental_total_sen = 30000;
    booking.pickup_fee_sen = 5000;
    booking.return_fee_sen = 2950;
    booking.starts_at = hoursFromNow(startsInHours);
  };

  it('gives back half the rental, both delivery fees and the deposit under Moderate two days ahead, in one rental refund, and the host earns the kept half less commission', async () => {
    withDelivery(48);
    const result = await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'Plans changed', actor: renter });
    expect(result).toMatchObject({
      ok: true,
      outcome: { refundPct: 50, rentalRefundSen: 15000, deliveryRefundSen: 7950, keptRentalSen: 15000, commissionSen: 1500, hostEarningSen: 13500 },
      refunds: { rentalSen: 22950, serviceFeeSen: 0, depositSen: 20000, totalSen: 42950 },
    });
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 22950, idempotencyKey: 'cancel:b1:rental' }));
    expect(rpcs('record_cancellation_earning')[0].payload).toEqual({ p_booking_id: 'b1', p_amount_sen: 13500 });
    // The stored outcome's rental still adds up to the rental paid, as mark_booking_cancelled checks.
    const stored = (rpcs('mark_booking_cancelled')[0].payload as { p_outcome: CancellationOutcome }).p_outcome;
    expect(stored.rentalRefundSen + stored.keptRentalSen).toBe(30000);
    expect(booking.cancellation_settled_at).not.toBeNull();
  });

  it('gives the delivery fees back when the host cancels, with the whole rental', async () => {
    withDelivery(10);
    const result = await cancelBooking({ bookingId: 'b1', by: 'host', reason: 'Car broke down', actor: null });
    expect(result).toMatchObject({ ok: true, outcome: { deliveryRefundSen: 7950, hostEarningSen: 0 }, refunds: { rentalSen: 37950, serviceFeeSen: 1200 } });
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 37950 }));
  });

  it('gives a booking never paid no delivery fees back', async () => {
    withDelivery(48);
    paid = false;
    expect(await previewCancellation('b1', 'renter')).toMatchObject({ outcome: { deliveryRefundSen: 0 }, refunds: { totalSen: 0 } });
  });

  it('caps the rental line, delivery included, by what is left of the rental and delivery after an earlier refund', async () => {
    withDelivery(48);
    refunds = [{ purpose: 'rental', amount_sen: 20000, status: 'succeeded' }];
    // 15000 + 7950 due, 20000 of it already refunded.
    expect(await previewCancellation('b1', 'renter')).toMatchObject({ refunds: { rentalSen: 2950 } });
    // The host still earns the kept half: the earlier refund went to the delivery fees first.
    await cancelBooking({ bookingId: 'b1', by: 'renter', reason: 'x', actor: renter });
    expect(rpcs('record_cancellation_earning')[0].payload).toEqual({ p_booking_id: 'b1', p_amount_sen: 13500 });
  });

  it('reads a stored outcome without a delivery refund as none', async () => {
    withDelivery(48);
    booking.status = 'cancelled';
    booking.cancellation_outcome = {
      by: 'renter', refundPct: 50, rentalRefundSen: 15000, serviceFeeRefundSen: 0, depositRefundSen: 20000,
      keptRentalSen: 15000, commissionSen: 1500, hostEarningSen: 13500, hostPenaltySen: 0,
    } as CancellationOutcome;
    expect(await settleCancellation('b1')).toBe(true);
    expect(issueRefund).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'rental', amountSen: 15000 }));
  });
});
