import 'server-only';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { DEFAULT_PRESETS, cancellationOutcome, policyFor, storedOutcome, validatePresets, type CancelBy, type CancellationOutcome, type CancellationPolicy } from './cancellation-rules';
import { returnDepositAfterCancel } from './deposit';
import { enqueueEmail } from './email/outbox';
import type { Locale } from './i18n/config';
import { pct } from './pricing';
import { issueRefund, refundable, rentalCap } from './refunds';
import { createServiceClient } from './supabase/server';
import type { Booking, DepositTransaction, Refund, RefundPurpose } from './types';

/** Unsettled cancellations the scheduled task retries per run; the rest wait for the next minute. */
const SETTLE_BATCH = 20;
/** The request that cancelled a booking settles it at once; the scheduled task leaves it this long before stepping in. */
const SETTLE_GRACE_MS = 60_000;
/** The reason on the refunds of a cancellation, which the renter sees in the refund email. */
const REFUND_REASON = 'Tempahan dibatalkan / Booking cancelled';
/** The note on a host's penalty, which the host sees on their earnings page. */
const PENALTY_NOTE = 'Penalti pembatalan oleh hos / Host cancellation penalty';

/** What goes back to the renter, in sen, for each part of the payment (see previewCancellation). rentalSen includes the delivery fees. */
export type RefundLines = { rentalSen: number; serviceFeeSen: number; depositSen: number; totalSen: number };

/** How the money goes back: to the card it was paid with, or by a bank transfer the admin makes (Billplz and cash). */
export type RefundMethod = 'card' | 'transfer';

export type CancelResult =
  | {
      ok: true;
      outcome: CancellationOutcome;
      /** What goes back to the renter: the outcome's amounts, each capped by what is still refundable of that part. */
      refunds: RefundLines;
      method: RefundMethod;
      /** False when the settlement stopped half way: the scheduled task finishes it and the admin was told. */
      settled: boolean;
    }
  | { ok: false; code: 'not_cancellable' | 'failed' };

const CANCEL_COLUMNS =
  'id, status, rental_status, host_id, starts_at, rental_total_sen, pickup_fee_sen, return_fee_sen, service_fee_sen, deposit_sen, deposit_online, commission_pct, cancellation_policy, customer_email, locale';
type CancelRow = Pick<
  Booking,
  | 'id'
  | 'status'
  | 'rental_status'
  | 'host_id'
  | 'starts_at'
  | 'rental_total_sen'
  | 'pickup_fee_sen'
  | 'return_fee_sen'
  | 'service_fee_sen'
  | 'deposit_sen'
  | 'deposit_online'
  | 'commission_pct'
  | 'cancellation_policy'
  | 'customer_email'
  | 'locale'
>;

/**
 * Only a confirmed booking not picked up yet. mark_booking_cancelled also takes a booking still pending payment, but
 * that is a hold or a request (which ends by its own rules: a decline, a lapse, or the hold expiry), never a cancellation.
 * The one guard for every caller: previewCancellation, and so cancelBooking.
 */
const cancellable = (b: Pick<Booking, 'status' | 'rental_status'>) => b.status === 'confirmed' && b.rental_status === 'not_started';

/**
 * What goes back of each part of the payment: what the outcome gives back of it, less what was already refunded of it
 * (by the admin, or by an earlier run), and never more than refundable() allows. The delivery fees go back with the
 * rental, in one rental-purpose line capped by what is left of the rental and the fees. The one place this is worked
 * out, for the settlement, the preview and the emails alike.
 */
function refundLines(
  booking: Pick<Booking, 'rental_total_sen' | 'pickup_fee_sen' | 'return_fee_sen' | 'service_fee_sen' | 'deposit_sen'>,
  outcome: Pick<CancellationOutcome, 'rentalRefundSen' | 'deliveryRefundSen' | 'serviceFeeRefundSen' | 'depositRefundSen'>,
  left: { rental: number; serviceFee: number; deposit: number },
): RefundLines {
  const line = (due: number, total: number, remaining: number) => Math.min(remaining, Math.max(0, due - (total - remaining)));
  const rentalSen = line(outcome.rentalRefundSen + outcome.deliveryRefundSen, rentalCap(booking), left.rental);
  const serviceFeeSen = line(outcome.serviceFeeRefundSen, booking.service_fee_sen, left.serviceFee);
  const depositSen = line(outcome.depositRefundSen, booking.deposit_sen, left.deposit);
  return { rentalSen, serviceFeeSen, depositSen, totalSen: rentalSen + serviceFeeSen + depositSen };
}

export type CancellationPreview = {
  ok: true;
  booking: CancelRow;
  /** The rule the cancellation falls under: the booking's own, or the moderate rule as the settings give it now. */
  policy: CancellationPolicy;
  outcome: CancellationOutcome;
  refunds: RefundLines;
  method: RefundMethod;
  /** The car is the business's own: nothing is recorded for its host, who is the admin. */
  hostIsBusiness: boolean;
};

/**
 * What cancelling this booking now, by this party, would cost each side: the same inputs cancelBooking uses, so the
 * renter's page, the admin's page and the cancellation itself cannot differ. Each refund line is the outcome's amount
 * less what was already refunded of that part, capped by what is still refundable. A booking never paid costs nothing.
 * Reads only; not_cancellable unless the booking is confirmed and not picked up.
 */
export async function previewCancellation(bookingId: string, by: CancelBy, now: Date = new Date()): Promise<CancellationPreview | { ok: false; code: 'not_cancellable' | 'failed' }> {
  const db = createServiceClient();
  const { data, error } = await db.from('bookings').select(CANCEL_COLUMNS).eq('id', bookingId).maybeSingle();
  if (error) return { ok: false, code: 'failed' };
  const booking = data as CancelRow | null;
  if (!booking || !cancellable(booking)) return { ok: false, code: 'not_cancellable' };

  const [hostRead, settingsRead, paymentsRead, refundsRead, depositsRead] = await Promise.all([
    db.from('hosts').select('is_business').eq('id', booking.host_id).maybeSingle(),
    db.from('app_settings').select('cancellation_presets, host_cancel_penalty_sen').eq('id', 1).single(),
    db.from('payments').select('id, provider').eq('booking_id', bookingId).eq('status', 'succeeded').limit(1),
    db.from('refunds').select('purpose, amount_sen, status').eq('booking_id', bookingId),
    db.from('deposit_transactions').select('kind, amount_sen, idempotency_key').eq('booking_id', bookingId),
  ]);
  if (hostRead.error || settingsRead.error || paymentsRead.error || refundsRead.error || depositsRead.error || !hostRead.data || !settingsRead.data) {
    return { ok: false, code: 'failed' };
  }
  const settings = settingsRead.data as { cancellation_presets: unknown; host_cancel_penalty_sen: number };
  // As mark_booking_cancelled checks it: paid once a payment succeeded.
  const payment = ((paymentsRead.data ?? []) as { provider: string }[])[0];
  const paid = !!payment;

  const policy = booking.cancellation_policy ?? policyFor('moderate', validatePresets(settings.cancellation_presets) ?? DEFAULT_PRESETS);
  const hostIsBusiness = !!(hostRead.data as { is_business: boolean }).is_business;
  const outcome = cancellationOutcome({
    by,
    policy,
    startsAt: new Date(booking.starts_at),
    now,
    rentalSen: paid ? booking.rental_total_sen : 0,
    serviceFeeSen: paid ? booking.service_fee_sen : 0,
    // A deposit taken at pickup was never paid, so there is none to give back.
    depositSen: paid && booking.deposit_online ? booking.deposit_sen : 0,
    deliverySen: paid ? booking.pickup_fee_sen + booking.return_fee_sen : 0,
    commissionPct: Number(booking.commission_pct),
    hostIsBusiness,
    penaltySen: paid ? settings.host_cancel_penalty_sen : 0,
  });
  const left = refundable(booking, (refundsRead.data ?? []) as RefundRow[], (depositsRead.data ?? []) as Pick<DepositTransaction, 'kind' | 'amount_sen' | 'idempotency_key'>[]);
  return { ok: true, booking, policy, outcome, refunds: refundLines(booking, outcome, left), method: payment?.provider === 'stripe' ? 'card' : 'transfer', hostIsBusiness };
}

/**
 * Cancels a booking and settles it. What it costs each side is worked out now (previewCancellation), under the rule
 * the booking was made under. A booking never paid costs nothing: its outcome is all zeros. The booking is cancelled
 * and the outcome stored in one step (mark_booking_cancelled), and the renter and the host are told at once, the
 * renter with what goes back to them; the settlement follows, and if it stops half way the scheduled task finishes
 * it (and the admin is told), so the cancellation stands either way. Calling it again for the same booking gets
 * 'not_cancellable'.
 */
export async function cancelBooking(input: { bookingId: string; by: CancelBy; reason: string; actor: SessionUser | null }): Promise<CancelResult> {
  const { bookingId, by, reason, actor } = input;
  const db = createServiceClient();
  const preview = await previewCancellation(bookingId, by);
  if (!preview.ok) return preview;
  const { booking, outcome, refunds, method, hostIsBusiness } = preview;

  const { data: marked, error: markError } = await db.rpc('mark_booking_cancelled', {
    p_booking_id: bookingId,
    p_by: by,
    p_outcome: outcome,
    p_reason: reason,
    p_actor: actor?.id ?? null,
  });
  if (markError) {
    console.error('[cancellation] not cancelled', bookingId, markError.code ?? markError.message);
    return { ok: false, code: 'failed' };
  }
  if (marked !== true) return { ok: false, code: 'not_cancellable' };
  await audit({ actor, action: 'cancellation.recorded', bookingId, entityType: 'booking', entityId: bookingId, metadata: { by, outcome } });
  // Told once the booking is cancelled, whether or not the money settles now (each email once: its own key).
  await enqueueEmail({
    dedupeKey: `booking_cancelled:${bookingId}`,
    to: booking.customer_email,
    locale: booking.locale,
    template: 'booking_cancelled',
    bookingId,
    data: {
      reason,
      by,
      outcome,
      refund: { rental_sen: refunds.rentalSen, service_fee_sen: refunds.serviceFeeSen, deposit_sen: refunds.depositSen, total_sen: refunds.totalSen },
      method,
    },
  });
  // The host is told (the business's own car resolves to the admin, who has no other notice of it). A community host
  // is also told what they earn or pay; nothing is recorded for the business, so its email has no such lines.
  await enqueueEmail({
    dedupeKey: `host_booking_cancelled:${bookingId}`,
    to: 'host',
    locale: await hostLocale(booking.host_id),
    template: 'host_booking_cancelled',
    bookingId,
    data: hostIsBusiness ? { by, host_is_business: true } : { by, host_earning_sen: outcome.hostEarningSen, host_penalty_sen: outcome.hostPenaltySen },
  });

  let settled = false;
  try {
    settled = await settleCancellation(bookingId);
  } catch (err) {
    // The scheduled task settles it later.
    console.error('[cancellation] not settled', bookingId, err instanceof Error ? err.message : 'error');
  }
  return { ok: true, outcome, refunds, method, settled };
}

const SETTLE_COLUMNS =
  'id, status, host_id, rental_total_sen, pickup_fee_sen, return_fee_sen, service_fee_sen, deposit_sen, deposit_online, deposit_status, deposit_release_at, commission_pct, cancellation_outcome, cancellation_settled_at';
type SettleRow = Pick<
  Booking,
  | 'id'
  | 'status'
  | 'host_id'
  | 'rental_total_sen'
  | 'pickup_fee_sen'
  | 'return_fee_sen'
  | 'service_fee_sen'
  | 'deposit_sen'
  | 'deposit_online'
  | 'deposit_status'
  | 'deposit_release_at'
  | 'commission_pct'
  | 'cancellation_outcome'
  | 'cancellation_settled_at'
>;
type RefundRow = Pick<Refund, 'purpose' | 'amount_sen' | 'status'>;

/** The settlement steps, as the admin's email names them. */
export type SettlementStep = 'rental' | 'service_fee' | 'deposit' | 'earning' | 'penalty';

/**
 * Settles a cancelled booking from its stored outcome, each step once only, and then marks it settled. The steps:
 * - the rental (with the delivery fees, which always go back) and the service fee: what the outcome gives back of
 *   each, less what was already refunded of it (by the admin, or by an earlier run), so never more than refundable()
 *   allows; keys cancel:{id}:rental and cancel:{id}:service_fee. A refund by bank transfer waits in the admin's queue and counts as done.
 * - the deposit paid online: made due back through the normal release (returnDepositAfterCancel), once; the release
 *   refunds it with its own key.
 * - the host's earning (record_cancellation_earning, once per booking): the outcome's, but never more than what is
 *   really kept of the rental once every refund of it is counted, less commission at the booking's rate, so the host
 *   is never credited money that went back to the renter. Left for a later run while the rental refund has failed.
 * - the penalty (key cancel:{id}:penalty).
 * Every step is tried; when any failed the booking is left unsettled, for the scheduled task to try again, the admin
 * is emailed once, and false is returned. A refund the provider refused is not made by trying again (its key returns
 * the same failed refund): the email says so, and the admin makes it by hand; the settlement then finishes on its own.
 */
export async function settleCancellation(bookingId: string): Promise<boolean> {
  const db = createServiceClient();
  const [bookingRead, refundsRead, depositsRead] = await Promise.all([
    db.from('bookings').select(SETTLE_COLUMNS).eq('id', bookingId).maybeSingle(),
    db.from('refunds').select('purpose, amount_sen, status').eq('booking_id', bookingId),
    db.from('deposit_transactions').select('kind, amount_sen, idempotency_key').eq('booking_id', bookingId),
  ]);
  if (bookingRead.error || refundsRead.error || depositsRead.error) return false;
  const booking = bookingRead.data as SettleRow | null;
  if (!booking || booking.status !== 'cancelled' || !booking.cancellation_outcome) return false;
  if (booking.cancellation_settled_at) return true;
  const outcome = storedOutcome(booking.cancellation_outcome);
  const refunds = (refundsRead.data ?? []) as RefundRow[];
  const left = refundable(booking, refunds, (depositsRead.data ?? []) as Pick<DepositTransaction, 'kind' | 'amount_sen' | 'idempotency_key'>[]);

  const failedSteps: SettlementStep[] = [];
  // Refunds the provider refused: trying again with the same key only returns the same failed refund.
  const refundsFailed: SettlementStep[] = [];
  const stepFailed = (step: SettlementStep, code: string) => {
    console.error('[cancellation] settlement step failed', bookingId, step, code);
    failedSteps.push(step);
  };

  const lines = refundLines(booking, outcome, left);
  const parts: [RefundPurpose & SettlementStep, number][] = [
    ['rental', lines.rentalSen],
    ['service_fee', lines.serviceFeeSen],
  ];
  for (const [purpose, amountSen] of parts) {
    if (amountSen <= 0) continue;
    const result = await issueRefund({ bookingId, purpose, amountSen, reason: REFUND_REASON, idempotencyKey: `cancel:${bookingId}:${purpose}`, actor: null });
    // The provider refused it now (PROVIDER_FAILED, the refund marked failed), or earlier (the same failed refund back).
    const refused = result.ok ? result.status === 'failed' : result.code === 'PROVIDER_FAILED';
    if (!result.ok) stepFailed(purpose, result.code);
    else if (result.status === 'failed') stepFailed(purpose, 'PROVIDER_FAILED');
    if (refused) refundsFailed.push(purpose);
  }

  // Once: a release already set (or done, or failed, which the release and its catch-up deal with) is left alone.
  const depositUntouched =
    booking.deposit_online && booking.deposit_status === 'collected' && booking.deposit_release_at === null && !refunds.some((r) => r.purpose === 'deposit');
  if (outcome.depositRefundSen > 0 && depositUntouched && (await returnDepositAfterCancel(bookingId, null)) === 'failed') stepFailed('deposit', 'failed');

  if (outcome.hostEarningSen > 0) {
    if (failedSteps.includes('rental')) stepFailed('earning', 'RENTAL_REFUND_PENDING');
    else {
      const earning = await earningKept(bookingId, booking, outcome.hostEarningSen);
      if (earning === null) stepFailed('earning', 'READ_FAILED');
      else if (earning > 0) {
        const { error } = await db.rpc('record_cancellation_earning', { p_booking_id: bookingId, p_amount_sen: earning });
        if (error) stepFailed('earning', error.code ?? error.message);
      }
    }
  }

  if (outcome.hostPenaltySen > 0) {
    const { data, error } = await db.rpc('record_host_ledger_entry', {
      p_host_id: booking.host_id,
      p_booking_id: bookingId,
      p_kind: 'penalty',
      p_amount_sen: -outcome.hostPenaltySen,
      p_note: PENALTY_NOTE,
      p_idempotency_key: `cancel:${bookingId}:penalty`,
      p_actor: null,
    });
    if (error) stepFailed('penalty', error.code ?? error.message);
    else if (data === 'recorded') {
      await audit({ action: 'host_ledger.penalty', bookingId, entityType: 'booking', entityId: bookingId, metadata: { host_id: booking.host_id, amount_sen: -outcome.hostPenaltySen } });
    }
  }

  if (failedSteps.length) {
    await enqueueEmail({
      dedupeKey: `admin_cancellation_unsettled:${bookingId}`,
      to: 'admin',
      locale: 'ms',
      template: 'admin_cancellation_unsettled',
      bookingId,
      data: refundsFailed.length ? { steps: failedSteps, refunds_failed: refundsFailed } : { steps: failedSteps },
    });
    return false;
  }

  const { data: settled, error } = await db
    .from('bookings')
    .update({ cancellation_settled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', bookingId)
    .is('cancellation_settled_at', null)
    .select('id');
  if (error) {
    console.error('[cancellation] not marked settled', bookingId, error.code);
    return false;
  }
  // Another run marked it settled first.
  if (!settled?.length) return true;

  await audit({ action: 'cancellation.settled', bookingId, entityType: 'booking', entityId: bookingId, metadata: { outcome } });
  return true;
}

/**
 * What the host earns from the cancellation: the outcome's earning, but no more than the rental left after every
 * rental refund that has not failed (read again, so the refund this settlement just made counts), less commission at
 * the booking's rate. A cancellation gives the delivery fees back first, so rental refunds count against them before
 * the rental. Null when the refunds cannot be read.
 */
async function earningKept(
  bookingId: string,
  booking: Pick<Booking, 'rental_total_sen' | 'pickup_fee_sen' | 'return_fee_sen' | 'commission_pct'>,
  outcomeEarning: number,
): Promise<number | null> {
  const { data, error } = await createServiceClient().from('refunds').select('purpose, amount_sen, status').eq('booking_id', bookingId);
  if (error) return null;
  const refunded = ((data ?? []) as RefundRow[]).filter((r) => r.purpose === 'rental' && r.status !== 'failed').reduce((sum, r) => sum + r.amount_sen, 0);
  const kept = Math.max(0, Math.min(booking.rental_total_sen, rentalCap(booking) - refunded));
  return Math.min(outcomeEarning, kept - pct(kept, Number(booking.commission_pct)));
}

/** The host's own language, as their account has it; Malay for the business host (the admin) or when unknown. */
export async function hostLocale(hostId: string): Promise<Locale> {
  const db = createServiceClient();
  const { data: host } = await db.from('hosts').select('user_id').eq('id', hostId).maybeSingle();
  if (!host?.user_id) return 'ms';
  const { data: profile } = await db.from('profiles').select('locale').eq('id', host.user_id).maybeSingle();
  return profile?.locale === 'en' ? 'en' : 'ms';
}

/**
 * The scheduled task: settles cancelled bookings whose settlement stopped half way (cancelled, with an outcome, not
 * settled), oldest first, a few per run. One booking's failure is logged and does not stop the others. Returns how
 * many it settled.
 */
export async function settlePendingCancellations(): Promise<number> {
  const { data, error } = await createServiceClient()
    .from('bookings')
    .select('id')
    .eq('status', 'cancelled')
    .not('cancellation_outcome', 'is', null)
    .is('cancellation_settled_at', null)
    .lt('cancelled_at', new Date(Date.now() - SETTLE_GRACE_MS).toISOString())
    .order('cancelled_at', { ascending: true })
    .limit(SETTLE_BATCH);
  if (error) throw new Error(`unsettled cancellations not read: ${error.code}`);
  let settled = 0;
  for (const { id } of (data ?? []) as { id: string }[]) {
    try {
      if (await settleCancellation(id)) settled++;
    } catch (err) {
      console.error('[cancellation] settlement failed', id, err instanceof Error ? err.message : 'error');
    }
  }
  return settled;
}
