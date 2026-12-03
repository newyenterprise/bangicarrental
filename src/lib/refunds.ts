import 'server-only';
import Stripe from 'stripe';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { enqueueEmail } from './email/outbox';
import { getStripe, mapRefundStatus, notifyRefund } from './payments';
import { createServiceClient } from './supabase/server';
import type { Booking, DepositTransaction, Refund, RefundPurpose } from './types';

export const REFUND_PURPOSES: readonly RefundPurpose[] = ['rental', 'service_fee', 'deposit'];

export const isRefundPurpose = (value: unknown): value is RefundPurpose => REFUND_PURPOSES.includes(value as RefundPurpose);

/**
 * What can still be refunded of each part of a booking's payment, as request_booking_refund caps it:
 * refunds that have not failed count against their own part, and the deposit is also reduced by its
 * deductions. A deposit taken at pickup (deposit_online false) cannot be refunded here.
 */
export function refundable(
  booking: Pick<Booking, 'rental_total_sen' | 'service_fee_sen' | 'deposit_sen' | 'deposit_online'>,
  refunds: Pick<Refund, 'purpose' | 'amount_sen' | 'status'>[],
  deposits: Pick<DepositTransaction, 'kind' | 'amount_sen'>[],
): { rental: number; serviceFee: number; deposit: number } {
  const committed = (purpose: RefundPurpose) =>
    refunds.filter((r) => r.purpose === purpose && r.status !== 'failed').reduce((sum, r) => sum + r.amount_sen, 0);
  const deducted = deposits.filter((d) => d.kind === 'deduction').reduce((sum, d) => sum + d.amount_sen, 0);
  return {
    rental: Math.max(0, booking.rental_total_sen - committed('rental')),
    serviceFee: Math.max(0, booking.service_fee_sen - committed('service_fee')),
    deposit: booking.deposit_online ? Math.max(0, booking.deposit_sen - deducted - committed('deposit')) : 0,
  };
}

export type RefundResult =
  | { ok: true; duplicate: boolean; status: string; /** Returned by a bank transfer the admin still has to make. */ byTransfer?: boolean }
  | { ok: false; code: string };

type RefundRequest = { refund_id: string; duplicate: boolean; status: string; provider?: string; payment_intent_id?: string | null };

/**
 * Refunds one part of a booking's payment (the rental, the service fee or the deposit) with an explicit
 * amount and reason. The idempotency key comes from the rendered form, so a double click or a retry
 * returns the first result, and the same key is passed to Stripe.
 *
 * A Stripe payment is refunded through the API. A Billplz or offline payment has no refund API: the
 * refund stays pending until the admin makes the bank transfer and records it (complete_manual_refund),
 * and the admin is told. The renter is asked for their bank details when none are saved.
 */
export async function issueRefund(input: {
  bookingId: string;
  purpose: RefundPurpose;
  amountSen: number;
  reason: string;
  idempotencyKey: string;
  actor: SessionUser | null;
}): Promise<RefundResult> {
  const db = createServiceClient();
  const { data, error } = await db.rpc('request_booking_refund', {
    p_booking_id: input.bookingId,
    p_purpose: input.purpose,
    p_amount_sen: input.amountSen,
    p_reason: input.reason,
    p_idempotency_key: input.idempotencyKey,
    p_actor: input.actor?.id ?? null,
  });
  if (error) return { ok: false, code: error.message.match(/[A-Z_]{4,}/)?.[0] ?? 'FAILED' };
  const request = data as RefundRequest;
  if (request.duplicate) return { ok: true, duplicate: true, status: request.status };

  if (request.provider !== 'stripe') {
    await queueTransferNotices(input, request.refund_id);
    return { ok: true, duplicate: false, status: 'pending', byTransfer: true };
  }

  try {
    if (!request.payment_intent_id) throw new Error('missing payment intent');
    const refund = await getStripe().refunds.create(
      {
        payment_intent: request.payment_intent_id,
        amount: input.amountSen,
        reason: 'requested_by_customer',
        metadata: { refund_row_id: request.refund_id, booking_id: input.bookingId, purpose: input.purpose },
      },
      { idempotencyKey: `refund-${input.idempotencyKey}` },
    );
    const status = mapRefundStatus(refund.status);
    await db
      .from('refunds')
      .update({ status, provider_refund_id: refund.id, failure_reason: refund.failure_reason ?? null, updated_at: new Date().toISOString() })
      .eq('id', request.refund_id);
    await db.rpc('sync_refund_totals', { p_booking_id: input.bookingId });
    if (status === 'succeeded') {
      if (input.purpose === 'deposit') await db.rpc('record_deposit_refund', { p_refund_id: request.refund_id, p_actor: input.actor?.id ?? null });
      await notifyRefund(input.bookingId, request.refund_id, input.amountSen, input.reason);
    }
    return { ok: true, duplicate: false, status };
  } catch (err) {
    const message = err instanceof Stripe.errors.StripeError ? (err.code ?? err.type) : 'refund_failed';
    await db.from('refunds').update({ status: 'failed', failure_reason: message, updated_at: new Date().toISOString() }).eq('id', request.refund_id);
    await audit({ actor: input.actor, action: 'refund.failed', bookingId: input.bookingId, entityType: 'refund', entityId: request.refund_id, metadata: { code: message } });
    return { ok: false, code: 'PROVIDER_FAILED' };
  }
}

/** A refund by bank transfer: the admin is told, and the renter is asked for bank details if none are saved. */
async function queueTransferNotices(input: { bookingId: string; purpose: RefundPurpose; amountSen: number; reason: string }, refundId: string): Promise<void> {
  const db = createServiceClient();
  const data = { amount_sen: input.amountSen, purpose: input.purpose, reason: input.reason };
  await enqueueEmail({ dedupeKey: `admin_refund_pending:${refundId}`, to: 'admin', locale: 'ms', template: 'admin_refund_pending', bookingId: input.bookingId, data });

  const { data: booking } = await db.from('bookings').select('renter_id, customer_email, locale').eq('id', input.bookingId).maybeSingle();
  if (!booking) return;
  if (booking.renter_id) {
    const { data: details, error } = await db.from('renter_bank_details').select('user_id').eq('user_id', booking.renter_id).maybeSingle();
    // On a failed read the renter is asked anyway: an extra request is better than a refund waiting unseen.
    if (details && !error) return;
  }
  await enqueueEmail({
    dedupeKey: `refund_bank_details_needed:${refundId}`,
    to: booking.customer_email,
    locale: booking.locale,
    template: 'refund_bank_details_needed',
    bookingId: input.bookingId,
    data: { amount_sen: input.amountSen, purpose: input.purpose },
  });
}
