'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { INVALID_INPUT, dbError, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { reverseRefundDeduction } from '@/lib/host/ledger';
import { formatRM } from '@/lib/money';
import { notifyRefund } from '@/lib/payments';
import { createServiceClient } from '@/lib/supabase/server';
import type { RefundPurpose } from '@/lib/types';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const Uuid = z.string().uuid();

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

/**
 * The admin made the bank transfer for a pending refund and records its reference. The database function
 * refuses a card refund, one that is not pending and a missing reference, and records a returned deposit in
 * the deposit ledger. The renter is told once, with the reference. The renter's account number never
 * leaves the queue page: it is not in the audit entry, the email or the messages here.
 */
export async function completeRefundAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const refundId = Uuid.safeParse(form.get('refund_id'));
  const reference = str(form, 'reference').slice(0, 200);
  if (!refundId.success) return { error: INVALID_INPUT, values };
  if (!reference) return { error: dbError({ message: 'REFERENCE_REQUIRED' }), values };

  const db = createServiceClient();
  const { data, error } = await db.rpc('complete_manual_refund', { p_refund_id: refundId.data, p_reference: reference, p_actor: actor.id });
  if (error) return { error: dbError(error), values };

  const { data: refund } = await db
    .from('refunds')
    .select('id, booking_id, purpose, amount_sen, reason, transfer_reference')
    .eq('id', refundId.data)
    .maybeSingle();
  if (refund?.transfer_reference) {
    // Queued once per refund, so a repeated click or a retry cannot tell the renter twice.
    await notifyRefund(refund.booking_id, refund.id, refund.amount_sen, refund.reason, {
      purpose: refund.purpose as RefundPurpose,
      transferReference: refund.transfer_reference,
    });
  }
  if (data === 'completed' && refund) {
    await audit({
      actor,
      action: 'refund.transfer_recorded',
      bookingId: refund.booking_id,
      entityType: 'refund',
      entityId: refund.id,
      metadata: { amount_sen: refund.amount_sen, purpose: refund.purpose, transfer_reference: refund.transfer_reference },
    });
  }
  revalidatePath('/admin/refunds');
  revalidatePath('/admin');
  if (refund) revalidatePath(`/admin/bookings/${refund.booking_id}`);

  if (data === 'duplicate') {
    return { warn: ['Bayaran balik ini sudah direkodkan sebagai dibayar. Tiada apa-apa diubah.', 'This refund was already recorded as paid. Nothing was changed.'] };
  }
  return { ok: ['Bayaran balik direkodkan sebagai dibayar dan penyewa dimaklumkan.', 'The refund is recorded as paid and the renter has been told.'] };
}

/**
 * Withdraws a refund that is waiting for a bank transfer (for example one with the wrong amount, or a deposit
 * release queued before a problem was found), with a reason. What a rental refund took off the host's earning is
 * given back (reverseRefundDeduction); when that cannot be written the refund stays cancelled and the admin is told. The database keeps the refund, marked failed as
 * cancelled, so it no longer counts against what can be refunded; a card refund is refused there. A deposit
 * that is not held comes back into the scheduled task's catch-up, and the admin can return it again from the
 * booking page; hold it first to keep it.
 */
export async function cancelRefundAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const refundId = Uuid.safeParse(form.get('refund_id'));
  const reason = str(form, 'reason').slice(0, 500);
  if (!refundId.success) return { error: INVALID_INPUT, values };
  if (reason.length < 3) return { error: ['Nyatakan sebab bayaran balik ini dibatalkan.', 'Give the reason for cancelling this refund.'], values };

  const db = createServiceClient();
  const { data, error } = await db.rpc('cancel_manual_refund', { p_refund_id: refundId.data, p_reason: reason, p_actor: actor.id });
  if (error) return { error: dbError(error), values };

  const { data: refund } = await db.from('refunds').select('id, booking_id, purpose, amount_sen').eq('id', refundId.data).maybeSingle();
  if (data === 'cancelled' && refund) {
    await audit({
      actor,
      action: 'refund.cancel_recorded',
      bookingId: refund.booking_id,
      entityType: 'refund',
      entityId: refund.id,
      metadata: { amount_sen: refund.amount_sen, purpose: refund.purpose },
    });
  }
  // A rental refund that took something off the host's earning gives it back now it will not be paid. Also on a
  // repeat, so a reversal that failed the first time is written then (it is never written twice).
  const reversal = await reverseRefundDeduction({ refundId: refundId.data, actor });
  revalidatePath('/admin/refunds');
  revalidatePath('/admin');
  if (reversal.status === 'recorded') revalidatePath('/admin/payouts');
  if (refund) {
    revalidatePath(`/admin/bookings/${refund.booking_id}`);
    revalidatePath(`/bookings/${refund.booking_id}`);
  }

  const reversalFailed: Msg = [
    'Potongan daripada pendapatan hos untuk bayaran balik ini tidak dapat dipulangkan. Rekodkan pelarasan di Bayaran kepada hos.',
    'The deduction this refund made from the host’s earning could not be given back. Record an adjustment on Host payouts.',
  ];
  if (data === 'duplicate') {
    const again: Msg = ['Bayaran balik ini sudah dibatalkan. Tiada apa-apa diubah.', 'This refund was already cancelled. Nothing was changed.'];
    return { warn: reversal.status === 'failed' ? [`${again[0]} ${reversalFailed[0]}`, `${again[1]} ${reversalFailed[1]}`] : again };
  }
  const done: Msg = ['Bayaran balik dibatalkan. Ia tidak lagi menunggu pindahan bank.', 'The refund is cancelled. It is no longer waiting for a bank transfer.'];
  if (reversal.status === 'failed') return { ok: done, warn: reversalFailed };
  if (reversal.status === 'recorded') {
    const amount = formatRM(reversal.amountSen);
    return { ok: [`${done[0]} ${amount} dipulangkan kepada pendapatan hos.`, `${done[1]} ${amount} given back to the host’s earning.`] };
  }
  return { ok: done };
}
