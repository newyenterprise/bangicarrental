'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { describeConflicts, loadBooking } from '@/lib/admin/data';
import { GENERIC_ERROR, INVALID_INPUT, dbError, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { holdReleasable } from '@/lib/booking-state';
import { cancelBooking, type CancelResult } from '@/lib/cancellation';
import { moveToRequestedDates } from '@/lib/date-change';
import { awardDeduction, releaseDeposit } from '@/lib/deposit';
import { enqueueEmail } from '@/lib/email/outbox';
import { confirmHandover, readingsFromForm, saveHandoverReadings, settleUnattended, type UnattendedChoice } from '@/lib/handover';
import { isHandoverKind } from '@/lib/handover-rules';
import { deductRefundFromEarning, type RefundDeduction } from '@/lib/host/ledger';
import { formatRM, parseRM } from '@/lib/money';
import { isRefundPurpose, issueRefund, refundable } from '@/lib/refunds';
import { answerRequest } from '@/lib/requests';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime, parseKlLocal } from '@/lib/time';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const Uuid = z.string().uuid();

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

function bookingId(form: FormData): string | null {
  const parsed = Uuid.safeParse(form.get('booking_id'));
  return parsed.success ? parsed.data : null;
}

const refresh = (id: string) => revalidatePath(`/admin/bookings/${id}`);

/**
 * Full or partial refund of one part of the payment (rental, service fee or deposit) with an explicit amount
 * and reason, capped at what is left of that part. Idempotent per rendered form. A rental refund on a returned
 * community booking also takes the refund less its commission off the host's earning, unless the admin unticked
 * "deduct from the host's earning" (see deductRefundFromEarning).
 */
export async function refundAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const key = Uuid.safeParse(form.get('idempotency_key'));
  const purpose = str(form, 'purpose');
  const amount = parseRM(str(form, 'amount'));
  const reason = str(form, 'reason');
  if (!id || !key.success) return { error: INVALID_INPUT, values };
  if (!isRefundPurpose(purpose)) return { error: dbError({ message: 'INVALID_PURPOSE' }), values };
  if (!amount || amount <= 0) return { error: ['Masukkan jumlah dalam RM, contohnya 350 atau 350.50.', 'Enter an amount in RM, for example 350 or 350.50.'], values };
  if (reason.length < 3) return { error: ['Nyatakan sebab bayaran balik.', 'Give a reason for the refund.'], values };

  const result = await issueRefund({ bookingId: id, purpose, amountSen: amount, reason, idempotencyKey: key.data, actor });
  refresh(id);
  revalidatePath('/admin');
  if (!result.ok) return { error: dbError({ message: result.code }), values };
  // A rental refund on a returned community booking comes off the host's earning when the admin left the box ticked.
  // A deposit or service fee refund never does. Keyed on the refund, so a resubmit (or a retry after a failure) is safe.
  const deduction =
    purpose === 'rental' && form.get('deduct_from_host') === 'on' && result.refundId && result.status !== 'failed'
      ? await deductRefundFromEarning({ refundId: result.refundId, actor })
      : null;
  if (deduction && deduction.status !== 'not_applicable') revalidatePath('/admin/payouts');
  const deductionNote = deductionMessage(deduction);
  if (result.duplicate) {
    const again: Msg = ['Bayaran balik ini sudah direkodkan. Tiada bayaran balik kedua dibuat.', 'This refund was already recorded. No second refund was made.'];
    return { warn: deductionNote?.warn ? [`${again[0]} ${deductionNote.warn[0]}`, `${again[1]} ${deductionNote.warn[1]}`] : again };
  }
  const done: Msg = result.byTransfer
    ? [
        `Bayaran balik ${formatRM(amount)} direkodkan dan menunggu pindahan bank. Buat pindahan kepada penyewa, kemudian rekodkan rujukannya.`,
        `Refund of ${formatRM(amount)} recorded and waiting for a bank transfer. Make the transfer to the renter, then record its reference.`,
      ]
    : result.status === 'succeeded'
      ? [`Bayaran balik ${formatRM(amount)} berjaya.`, `Refund of ${formatRM(amount)} succeeded.`]
      : [`Bayaran balik ${formatRM(amount)} dihantar dan sedang diproses.`, `Refund of ${formatRM(amount)} submitted and processing.`];
  if (deductionNote?.warn) return { ok: done, warn: deductionNote.warn };
  return { ok: deductionNote?.ok ? [`${done[0]} ${deductionNote.ok[0]}`, `${done[1]} ${deductionNote.ok[1]}`] : done };
}

/** What the admin is told about the host's earning after a rental refund. Nothing when it was not asked for or does not apply. */
function deductionMessage(deduction: RefundDeduction | null): { ok?: Msg; warn?: Msg } | null {
  if (!deduction || deduction.status === 'not_applicable') return null;
  if (deduction.status === 'failed') {
    return {
      warn: [
        'Pendapatan hos tidak dapat dikurangkan. Rekodkan pelarasan di Bayaran kepada hos.',
        'The host’s earning could not be reduced. Record an adjustment on Host payouts.',
      ],
    };
  }
  const amount = formatRM(deduction.amountSen);
  if (deduction.paidOut) {
    return {
      ok: [
        `Pendapatan tempahan ini sudah dibayar kepada hos, jadi ${amount} akan ditolak daripada bayaran hos yang seterusnya.`,
        `The earning of this booking was already paid out to the host, so ${amount} will be taken off the host’s next payout.`,
      ],
    };
  }
  return { ok: [`${amount} ditolak daripada pendapatan hos.`, `${amount} taken off the host’s earning.`] };
}

/**
 * Records a cash payment for a booking that was added by hand before every booking went through the site
 * (source 'manual'), confirmed and still unpaid, so it can be handed over. No new hand-made bookings can be
 * created; this only lets the existing ones be completed. Any other booking is refused.
 */
export async function cashPaymentAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const amount = parseRM(str(form, 'amount'));
  const note = str(form, 'note').slice(0, 500);
  if (!id) return { error: INVALID_INPUT, values };
  if (!amount || amount <= 0) return { error: ['Masukkan jumlah dalam RM.', 'Enter an amount in RM.'], values };

  const db = createServiceClient();
  const { data: booking, error: readError } = await db.from('bookings').select('source').eq('id', id).maybeSingle();
  if (readError) return { error: dbError(readError), values };
  if (!booking) return { error: INVALID_INPUT, values };
  if (booking.source !== 'manual') {
    return { error: ['Bayaran tunai hanya boleh direkodkan untuk tempahan yang ditambah secara manual.', 'A cash payment can only be recorded for a booking that was added by hand.'], values };
  }

  const now = new Date().toISOString();
  // The guards make a double submit a no-op and keep this to hand-made bookings.
  const { data: updated, error } = await db
    .from('bookings')
    .update({ payment_status: 'paid', paid_at: now, updated_at: now })
    .eq('id', id)
    .eq('source', 'manual')
    .eq('status', 'confirmed')
    .eq('payment_status', 'unpaid')
    .select('id');
  if (error) return { error: dbError(error), values };
  if (!updated?.length) return { warn: ['Tempahan ini bukan tempahan disahkan yang belum dibayar.', 'This booking is not a confirmed, unpaid booking.'] };
  const { error: insertError } = await db
    .from('payments')
    .insert({ booking_id: id, provider: 'manual', amount_sen: amount, status: 'succeeded', method: 'cash', note: note || null, paid_at: now });
  if (insertError) {
    // Without its payment record the booking must not count as paid.
    await db.from('bookings').update({ payment_status: 'unpaid', paid_at: null, updated_at: new Date().toISOString() }).eq('id', id).eq('paid_at', now);
    return { error: GENERIC_ERROR, values };
  }
  await audit({ actor, action: 'payment.recorded_offline', bookingId: id, entityType: 'booking', entityId: id, metadata: { amount_sen: amount } });
  refresh(id);
  return { ok: [`Bayaran tunai ${formatRM(amount)} direkodkan.`, `Cash payment of ${formatRM(amount)} recorded.`] };
}

/**
 * Security deposit ledger entry: collected, deduction (with reason) or returned. A deposit paid online was
 * collected by the payment and goes back by refund, so for it only a deduction is recorded here, and never
 * more than is left of it.
 */
export async function depositAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const key = Uuid.safeParse(form.get('idempotency_key'));
  const kind = str(form, 'kind');
  const amount = parseRM(str(form, 'amount'));
  const reason = str(form, 'reason');
  if (!id || !key.success || !['collected', 'deduction', 'returned'].includes(kind)) return { error: INVALID_INPUT, values };
  if (!amount || amount <= 0) return { error: ['Masukkan jumlah dalam RM.', 'Enter an amount in RM.'], values };
  if (kind === 'deduction' && reason.length < 3) return { error: ['Potongan memerlukan sebab.', 'A deduction needs a reason.'], values };

  const db = createServiceClient();
  const [bookingRead, refundsRead, depositsRead] = await Promise.all([
    db.from('bookings').select('rental_total_sen, pickup_fee_sen, return_fee_sen, service_fee_sen, deposit_sen, deposit_online').eq('id', id).maybeSingle(),
    db.from('refunds').select('purpose, amount_sen, status').eq('booking_id', id),
    db.from('deposit_transactions').select('kind, amount_sen, idempotency_key').eq('booking_id', id),
  ]);
  if (bookingRead.error || refundsRead.error || depositsRead.error) return { error: GENERIC_ERROR, values };
  if (!bookingRead.data) return { error: INVALID_INPUT, values };
  if (bookingRead.data.deposit_online) {
    if (kind !== 'deduction') {
      return { error: ['Deposit ini dibayar online: ia dipulangkan melalui bayaran balik. Rekodkan potongan sahaja di sini.', 'This deposit was paid online: it goes back by refund. Only record a deduction here.'], values };
    }
    // A refund of the deposit that is still pending counts too, so the deposit is never given out twice.
    const left = refundable(bookingRead.data, refundsRead.data ?? [], depositsRead.data ?? []).deposit;
    if (amount > left) {
      return { error: [`Potongan melebihi baki deposit (${formatRM(left)}).`, `The deduction is more than is left of the deposit (${formatRM(left)}).`], values };
    }
  }

  const { data, error } = await db.rpc('record_deposit_transaction', {
    p_booking_id: id,
    p_kind: kind,
    p_amount_sen: amount,
    p_method: str(form, 'method') || null,
    p_reason: reason || null,
    p_idempotency_key: key.data,
    p_actor: actor.id,
  });
  refresh(id);
  if (error) return { error: dbError(error), values };
  if (data === 'duplicate') return { warn: ['Transaksi ini sudah direkodkan.', 'This entry was already recorded.'] };
  return { ok: [`Direkodkan: ${formatRM(amount)}.`, `Recorded: ${formatRM(amount)}.`] };
}

/** Why a deduction could not be passed on to the host, by awardDeduction's code. */
const AWARD_ERRORS: Record<string, Msg> = {
  NOT_FOUND: ['Potongan tidak dijumpai pada tempahan ini.', 'The deduction was not found on this booking.'],
  NOT_DEDUCTION: ['Hanya potongan deposit boleh diberikan kepada hos.', 'Only a deposit deduction can be passed on to the host.'],
  BUSINESS_HOST: ['Kereta ini milik perniagaan: potongan kekal dengan perniagaan.', 'This car belongs to the business: the deduction stays with the business.'],
  INVALID_AMOUNT: ['Masukkan jumlah dalam RM.', 'Enter an amount in RM.'],
  EXCEEDS_DEDUCTION: ['Jumlah melebihi potongan.', 'The amount is more than the deduction.'],
  NOTE_REQUIRED: ['Tulis nota untuk hos.', 'Write a note for the host.'],
};

/**
 * Passes a deposit deduction (or part of it) on to the host of a community booking, as a deposit award on the
 * host's ledger. No more than the deduction, and once per deduction.
 */
export async function awardDeductionAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const deductionId = Uuid.safeParse(form.get('deposit_transaction_id'));
  const amount = parseRM(str(form, 'amount'));
  const note = str(form, 'note');
  if (!id || !deductionId.success) return { error: INVALID_INPUT, values };
  if (!amount || amount <= 0) return { error: AWARD_ERRORS.INVALID_AMOUNT, values };
  if (note.length < 3) return { error: AWARD_ERRORS.NOTE_REQUIRED, values };

  const outcome = await awardDeduction({ bookingId: id, depositTransactionId: deductionId.data, amountSen: amount, note, actor });
  refresh(id);
  revalidatePath('/admin/payouts');
  revalidatePath('/host/earnings');
  if (!outcome.ok) return { error: AWARD_ERRORS[outcome.code] ?? GENERIC_ERROR, values };
  if (outcome.duplicate) return { warn: ['Potongan ini sudah diberikan kepada hos.', 'This deduction was already passed on to the host.'] };
  return { ok: [`${formatRM(outcome.amountSen)} ditambah kepada pendapatan hos.`, `${formatRM(outcome.amountSen)} added to the host's earnings.`] };
}

/** Reads the booking for the hold and release actions: only a deposit paid online and still held is changed by them. */
async function heldOnlineDeposit(id: string) {
  const { data, error } = await createServiceClient().from('bookings').select('deposit_online, deposit_status, rental_status, status, deposit_hold').eq('id', id).maybeSingle();
  if (error) return { error: dbError(error) };
  if (!data) return { error: INVALID_INPUT };
  if (!data.deposit_online || data.deposit_status !== 'collected') {
    return { error: ['Tiada deposit dibayar online yang masih dipegang untuk tempahan ini.', 'This booking has no deposit paid online that is still held.'] as Msg };
  }
  return { booking: data };
}

/**
 * Holds an online deposit back (for example while damage is checked), with a reason. The reason is for admins
 * only, so it goes into the audit entry and never onto the booking, whose every column the renter can read. The
 * release time is kept as it is: the scheduled task skips a held deposit, and releasing it later does not depend
 * on that time.
 */
export async function holdDepositAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const reason = str(form, 'reason').slice(0, 2000);
  if (!id) return { error: INVALID_INPUT, values };
  if (reason.length < 3) return { error: ['Nyatakan sebab deposit ditahan.', 'Give the reason for holding the deposit.'], values };
  const checked = await heldOnlineDeposit(id);
  if (checked.error) return { error: checked.error, values };

  const { data: held, error } = await createServiceClient()
    .from('bookings')
    .update({ deposit_hold: true, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('deposit_online', true)
    .eq('deposit_status', 'collected')
    .select('id');
  if (error) return { error: dbError(error), values };
  if (!held?.length) return { warn: ['Deposit ini sudah diselesaikan.', 'This deposit was already settled.'] };
  await audit({ actor, action: 'deposit.held', bookingId: id, entityType: 'booking', entityId: id, metadata: { by: 'admin', reason } });
  refresh(id);
  revalidatePath(`/bookings/${id}`);
  return { ok: ['Deposit ditahan. Ia tidak akan dipulangkan sehingga anda melepaskannya.', 'Deposit held. It will not be returned until you release it.'] };
}

/**
 * Releases an online deposit after the car is back, or once the booking was cancelled: clears the hold and returns
 * what is left now, through the same path (and the same idempotency key) as the scheduled task. The release time
 * is set to now first, so a refund that fails here is tried again by the scheduled task.
 */
export async function releaseDepositAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const id = bookingId(form);
  if (!id) return { error: INVALID_INPUT };
  const checked = await heldOnlineDeposit(id);
  if (checked.error) return { error: checked.error };
  if (checked.booking.rental_status !== 'returned' && checked.booking.status !== 'cancelled') {
    return { error: ['Kereta belum dipulangkan.', 'The car has not been returned yet.'] };
  }

  const { error } = await createServiceClient()
    .from('bookings')
    .update({ deposit_hold: false, deposit_release_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('deposit_status', 'collected');
  if (error) return { error: dbError(error) };
  await audit({ actor, action: 'deposit.hold_released', bookingId: id, entityType: 'booking', entityId: id, metadata: { was_held: checked.booking.deposit_hold } });

  const outcome = await releaseDeposit(id, actor);
  refresh(id);
  revalidatePath(`/bookings/${id}`);
  revalidatePath('/admin');
  revalidatePath('/admin/refunds');
  switch (outcome.kind) {
    case 'card':
      return { ok: [`Deposit ${formatRM(outcome.amountSen)} dipulangkan ke kad penyewa.`, `Deposit of ${formatRM(outcome.amountSen)} returned to the renter's card.`] };
    case 'transfer':
      return {
        ok: [
          `Deposit ${formatRM(outcome.amountSen)} menunggu dalam baris bayaran balik untuk pindahan bank. Buat pindahan kepada penyewa, kemudian rekodkan rujukannya.`,
          `Deposit of ${formatRM(outcome.amountSen)} is waiting in the refund queue for a bank transfer. Make the transfer to the renter, then record its reference.`,
        ],
      };
    case 'already':
      return { warn: ['Pemulangan deposit ini sudah dimulakan. Tiada bayaran balik kedua dibuat.', 'Returning this deposit was already started. No second refund was made.'] };
    case 'nothing_left':
      return { ok: ['Tiada baki deposit untuk dipulangkan.', 'Nothing is left of the deposit to return.'] };
    case 'held':
      // Only the scheduled task gets this; the hold was cleared above.
      return { warn: ['Deposit ini ditahan.', 'This deposit is held back.'] };
    case 'failed':
      return {
        error: [
          `Deposit tidak dapat dipulangkan (${outcome.code}). Sistem akan mencuba lagi; jika ia terus gagal, guna borang Bayaran balik.`,
          `The deposit could not be returned (${outcome.code}). It will be tried again; if it keeps failing, use the Refund form.`,
        ],
      };
  }
}

/** Pickup or return readings (odometer, fuel, notes, a return's problem). Does not change the rental status. */
export async function saveHandoverAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const kind = form.get('kind');
  if (!id || !isHandoverKind(kind)) return { error: INVALID_INPUT, values };
  const result = await saveHandoverReadings(readingsFromForm(form, id, kind), { user: actor, role: 'admin' });
  return result.error ? { ...result, values } : result;
}

/** Confirms a pickup or return once it has its photos; a pickup also needs the booking ready and the car's papers valid. */
export async function confirmHandoverAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const id = bookingId(form);
  const kind = form.get('kind');
  if (!id || !isHandoverKind(kind)) return { error: INVALID_INPUT };
  return confirmHandover({ bookingId: id, kind }, { user: actor, role: 'admin' });
}

/** How an admin cancels: under the car's own rule, or with everything refunded. Required, never assumed. */
const CHOICE_REQUIRED: Msg = ['Pilih cara membatalkan: ikut peraturan kereta atau bayaran balik penuh.', 'Choose how to cancel: apply the car’s rule or a full refund.'];

function cancelChoice(form: FormData): 'admin_policy' | 'admin_full' | null {
  const choice = str(form, 'choice');
  return choice === 'admin_policy' || choice === 'admin_full' ? choice : null;
}

const NOT_CANCELLABLE: Msg = ['Tempahan ini tidak boleh dibatalkan (sudah diambil, dibatalkan atau tamat tempoh).', 'This booking cannot be cancelled (already picked up, cancelled or expired).'];

/**
 * The message after a cancellation, in both languages: the cancellation itself, what goes back to the renter for each
 * part of the payment, how a refund by bank transfer is made, and whether the money has settled.
 */
function cancelledMessage(lead: Msg, done: Extract<CancelResult, { ok: true }>): Msg {
  const r = done.refunds;
  const [ms, en] = lead;
  const amounts =
    r.totalSen > 0
      ? [
          ` Bayaran balik: sewa ${formatRM(r.rentalSen)}, caj perkhidmatan ${formatRM(r.serviceFeeSen)}, deposit ${formatRM(r.depositSen)} (jumlah ${formatRM(r.totalSen)}).`,
          ` Refund: rental ${formatRM(r.rentalSen)}, service fee ${formatRM(r.serviceFeeSen)}, deposit ${formatRM(r.depositSen)} (total ${formatRM(r.totalSen)}).`,
        ]
      : [' Tiada bayaran balik perlu dibuat.', ' No refund is due.'];
  const transfer =
    r.totalSen > 0 && done.method === 'transfer'
      ? [' Bayaran balik melalui pindahan bank menunggu dalam baris Bayaran balik.', ' Refunds by bank transfer wait in the Refunds queue.']
      : ['', ''];
  const pending = done.settled
    ? ['', '']
    : [
        ' Penyelesaian wang belum siap; tugas berjadual akan menyiapkannya dan anda akan diemel jika ia gagal.',
        ' Settling the money has not finished; the scheduled task will finish it and you will be emailed if it fails.',
      ];
  return [`${ms}${amounts[0]}${transfer[0]}${pending[0]}`, `${en}${amounts[1]}${transfer[1]}${pending[1]}`];
}

/**
 * Admin decision on a renter's cancellation or date-change request. Approving an old cancellation request cancels the
 * booking with the admin's required choice (the car's rule, or a full refund) and settles it.
 */
export async function decideRequestAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const requestId = Uuid.safeParse(form.get('request_id'));
  const decision = str(form, 'decision');
  const response = str(form, 'response').slice(0, 2000);
  if (!id || !requestId.success || !['approved', 'declined'].includes(decision)) return { error: INVALID_INPUT, values };
  if (decision === 'declined' && response.length < 3) return { error: ['Beri penjelasan ringkas kepada penyewa.', 'Give the renter a short explanation.'], values };

  const db = createServiceClient();
  const { data: request } = await db.from('booking_requests').select('*').eq('id', requestId.data).maybeSingle();
  if (!request || request.booking_id !== id) return { error: INVALID_INPUT, values };
  if (request.status !== 'pending') return { warn: ['Permintaan ini sudah diputuskan.', 'This request was already decided.'] };
  const bundle = await loadBooking(id);
  if (!bundle) return { error: INVALID_INPUT, values };

  let cancelled: Extract<CancelResult, { ok: true }> | null = null;
  if (decision === 'approved' && request.kind === 'cancellation') {
    const choice = cancelChoice(form);
    if (!choice) return { error: CHOICE_REQUIRED, values };
    const result = await cancelBooking({ bookingId: id, by: choice, reason: response || 'Customer request', actor });
    if (!result.ok) return { error: result.code === 'failed' ? GENERIC_ERROR : NOT_CANCELLABLE, values };
    cancelled = result;
  }

  if (decision === 'approved' && request.kind === 'date_change') {
    const start = request.requested_starts_at ? new Date(request.requested_starts_at) : null;
    const end = request.requested_ends_at ? new Date(request.requested_ends_at) : null;
    if (!start || !end) return { error: INVALID_INPUT, values };
    // The same conflict check, move and agreement as the host's decision; an old request may still be of another length.
    const moved = await moveToRequestedDates({ bookingId: id, vehicleId: bundle.booking.vehicle_id, prepBufferMinutes: bundle.vehicle?.prep_buffer_minutes ?? 0, start, end, actor });
    if (!moved.ok) return { error: moved.reason === 'conflict' ? describeConflicts(moved.conflicts, formatDateTime) : dbError(moved.error), values };
  }

  await db
    .from('booking_requests')
    .update({ status: decision, admin_response: response || null, decided_by: actor.id, decided_at: new Date().toISOString() })
    .eq('id', request.id)
    .eq('status', 'pending');
  await audit({ actor, action: `request.${decision}`, bookingId: id, entityType: 'booking_request', entityId: request.id, metadata: { kind: request.kind } });
  await enqueueEmail({
    dedupeKey: `request_outcome:${request.id}`,
    to: bundle.booking.customer_email,
    locale: bundle.booking.locale,
    template: 'request_outcome',
    bookingId: id,
    data: { kind: request.kind, status: decision, response },
  });
  refresh(id);
  revalidatePath('/admin');
  if (cancelled) {
    revalidatePath(`/bookings/${id}`);
    return { ok: cancelledMessage(['Tempahan dibatalkan dan penyewa dimaklumkan.', 'Booking cancelled and the renter told.'], cancelled) };
  }
  if (decision === 'approved') {
    return { ok: ['Tarikh ditukar dan penyewa dimaklumkan. Harga asal dikekalkan; sebarang perbezaan diurus secara berasingan.', 'Dates changed and the renter told. The original price is kept; settle any difference separately.'] };
  }
  return { ok: ['Permintaan ditolak dan penyewa dimaklumkan.', 'Request declined and the renter told.'] };
}

/** Move a booking to other dates and/or another unit. Conflicts are shown before anything changes. */
export async function moveBookingAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const vehicleId = Uuid.safeParse(form.get('vehicle_id'));
  const start = parseKlLocal(str(form, 'from'));
  const end = parseKlLocal(str(form, 'to'));
  if (!id || !vehicleId.success || !start || !end) return { error: INVALID_INPUT, values };
  if (end <= start) return { error: dbError({ message: 'INVALID_PERIOD' }), values };

  const db = createServiceClient();
  const { data: vehicle } = await db.from('vehicles').select('id, prep_buffer_minutes').eq('id', vehicleId.data).maybeSingle();
  if (!vehicle) return { error: dbError({ message: 'VEHICLE_NOT_FOUND' }), values };
  // The car's own turnaround time, as move_booking uses; conflicts are shown before anything changes.
  const moved = await moveToRequestedDates({ bookingId: id, vehicleId: vehicle.id, prepBufferMinutes: vehicle.prep_buffer_minutes ?? 0, start, end, actor });
  if (!moved.ok) return { error: moved.reason === 'conflict' ? describeConflicts(moved.conflicts, formatDateTime) : dbError(moved.error), values };
  const ensured = moved.agreement;
  refresh(id);
  revalidatePath('/admin/calendar');
  if (ensured === 'created') {
    return { ok: ['Tempahan dipindahkan. Perjanjian versi baharu dijana dan penyewa perlu menandatangani semula.', 'Booking moved. A new agreement version was generated and the renter must sign again.'] };
  }
  return { ok: ['Tempahan dipindahkan. Harga asal dikekalkan.', 'Booking moved. The original price is kept.'] };
}

/**
 * Cancel a booking and free the unit, with the admin's required choice: apply the car's cancellation rule, or refund
 * everything. cancelBooking settles it: the refunds, the deposit, the host's earning, and tells the renter and the host.
 */
export async function cancelBookingAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const reason = str(form, 'reason').slice(0, 2000);
  if (!id) return { error: INVALID_INPUT, values };
  const choice = cancelChoice(form);
  if (!choice) return { error: CHOICE_REQUIRED, values };
  if (reason.length < 3) return { error: ['Nyatakan sebab pembatalan. Penyewa akan nampak sebab ini.', 'Give a cancellation reason. The renter will see it.'], values };

  const result = await cancelBooking({ bookingId: id, by: choice, reason, actor });
  if (!result.ok) return { error: result.code === 'failed' ? GENERIC_ERROR : NOT_CANCELLABLE, values };
  refresh(id);
  revalidatePath('/admin');
  revalidatePath('/admin/calendar');
  revalidatePath(`/bookings/${id}`);
  return { ok: cancelledMessage(['Tempahan dibatalkan dan tarikh dilepaskan.', 'Booking cancelled and the dates released.'], result) };
}

/** A hold that is no longer there to release (paid, released or cancelled meanwhile). */
const NOT_HELD: Msg = ['Tempahan ini tidak lagi menunggu bayaran; tiada apa-apa diubah.', 'This booking is no longer waiting for payment; nothing was changed.'];

/**
 * "Release hold": frees the car's dates held by a booking stuck in pending payment (a payment that needs attention, a
 * payment stuck processing, a checkout that cannot be closed). release_booking_hold ends the hold, marks the booking
 * expired and its open or processing payments expired, keeps a payment that needs attention flagged, and writes its own
 * system audit entry; this adds the admin's. It moves no money: a payment already taken stays on the booking for the
 * admin to refund. Refused while the hold's own time has not run out, and for a request still within its window (the
 * host's answer, or the renter's payment): those end by their own rules.
 */
export async function releaseHoldAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const id = bookingId(form);
  if (!id) return { error: INVALID_INPUT };

  const db = createServiceClient();
  const { data: booking, error: readError } = await db
    .from('bookings')
    .select('status, approval_status, payment_status, host_respond_by, pay_by, hold_expires_at')
    .eq('id', id)
    .maybeSingle();
  if (readError) return { error: dbError(readError) };
  if (!booking) return { error: INVALID_INPUT };
  if (booking.status !== 'pending_payment') return { warn: NOT_HELD };
  if (!holdReleasable(booking, new Date())) {
    return {
      error: [
        'Tempahan ini masih dalam tempohnya (pembayaran penyewa, atau jawapan hos bagi permintaan). Ia tamat dengan sendirinya; tunggu sehingga tempoh itu berakhir.',
        'This booking is still within its window (the renter’s payment, or the host’s answer to a request). It ends by itself; wait until that window is over.',
      ],
    };
  }

  const { data: released, error } = await db.rpc('release_booking_hold', { p_booking_id: id, p_payment_status: 'expired' });
  if (error) return { error: dbError(error) };
  refresh(id);
  revalidatePath('/admin');
  revalidatePath('/admin/calendar');
  revalidatePath(`/bookings/${id}`);
  // Paid, released or cancelled by something else meanwhile: release_booking_hold changed nothing.
  if (released !== true) return { warn: NOT_HELD };
  await audit({
    actor,
    action: 'booking.hold_released_by_admin',
    bookingId: id,
    entityType: 'booking',
    entityId: id,
    metadata: { payment_status: booking.payment_status, approval_status: booking.approval_status },
  });
  return {
    ok: [
      'Tempahan sementara dilepaskan: tarikh kereta kini kosong. Tiada wang dipulangkan; jika bayaran telah diterima, buat bayaran balik di bahagian Bayaran.',
      'Hold released: the car’s dates are free again. No money was returned; if a payment was received, refund it in the Payment section.',
    ],
  };
}

/**
 * Closes a booking whose car was not taken, with the amounts the admin was shown (sent back with the form): when either
 * has changed nothing is cancelled. settleUnattended holds the rules; this only reads the form and words the result.
 */
async function settleUnattendedBy(form: FormData, by: UnattendedChoice, lead: Msg): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const id = bookingId(form);
  if (!id) return { error: INVALID_INPUT };
  const result = await settleUnattended({ bookingId: id, by, shown: { refund: str(form, 'shown_refund'), earning: str(form, 'shown_earning') } }, { user: actor, role: 'admin' });
  refresh(id);
  if (!result.ok) return { error: result.error };
  revalidatePath('/admin');
  revalidatePath(`/bookings/${id}`);
  return { ok: cancelledMessage(lead, result.done) };
}

/**
 * Marks the renter a no-show: the booking is cancelled and settled under the last tier of the car's rule. Allowed once the
 * wait after the pickup time has passed; a booking whose handover the host refused may be treated as a no-show at once.
 */
export async function markNoShowAction(_prev: FormState, form: FormData): Promise<FormState> {
  return settleUnattendedBy(form, 'no_show', ['Penyewa ditanda tidak hadir dan tempahan dibatalkan.', 'The renter was marked a no-show and the booking cancelled.']);
}

/** For a handover the host refused: cancels the booking and refunds everything. */
export async function refundRefusedHandoverAction(_prev: FormState, form: FormData): Promise<FormState> {
  return settleUnattendedBy(form, 'admin_full', ['Tempahan dibatalkan dan semuanya dipulangkan.', 'The booking was cancelled and everything refunded.']);
}

/**
 * An admin accepts or declines a request on any car (a suspended host cannot answer, so the admin must be able to).
 * respond_to_request checks again that the actor is an admin and writes the audit entry.
 */
export async function answerRequestAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const id = bookingId(form);
  const answer = str(form, 'answer');
  if (!id || (answer !== 'accept' && answer !== 'decline')) return { error: INVALID_INPUT };
  return answerRequest(id, answer === 'accept', actor);
}
