'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { describeConflicts, findConflicts, loadBooking } from '@/lib/admin/data';
import { GENERIC_ERROR, INVALID_INPUT, dbError, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { ensureAgreementCurrent } from '@/lib/agreements';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { enqueueEmail } from '@/lib/email/outbox';
import { confirmHandover, readingsFromForm, saveHandoverReadings } from '@/lib/handover';
import { isHandoverKind } from '@/lib/handover-rules';
import { formatRM, parseRM } from '@/lib/money';
import { isRefundPurpose, issueRefund } from '@/lib/refunds';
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
 * and reason, capped at what is left of that part. Idempotent per rendered form.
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
  if (result.duplicate) {
    return { warn: ['Bayaran balik ini sudah direkodkan. Tiada bayaran balik kedua dibuat.', 'This refund was already recorded. No second refund was made.'] };
  }
  if (result.byTransfer) {
    return {
      ok: [
        `Bayaran balik ${formatRM(amount)} direkodkan dan menunggu pindahan bank. Buat pindahan kepada penyewa, kemudian rekodkan rujukannya.`,
        `Refund of ${formatRM(amount)} recorded and waiting for a bank transfer. Make the transfer to the renter, then record its reference.`,
      ],
    };
  }
  return result.status === 'succeeded'
    ? { ok: [`Bayaran balik ${formatRM(amount)} berjaya.`, `Refund of ${formatRM(amount)} succeeded.`] }
    : { ok: [`Bayaran balik ${formatRM(amount)} dihantar dan sedang diproses.`, `Refund of ${formatRM(amount)} submitted and processing.`] };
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

/** Security deposit ledger entry: collected, deduction (with reason) or returned. */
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

  const { data, error } = await createServiceClient().rpc('record_deposit_transaction', {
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

/** Admin decision on a renter's cancellation or date-change request. Never refunds by itself. */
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

  if (decision === 'approved' && request.kind === 'cancellation') {
    const { data: cancelled, error } = await db.rpc('cancel_booking', { p_booking_id: id, p_reason: response || 'Customer request', p_actor: actor.id });
    if (error) return { error: dbError(error), values };
    if (cancelled !== true) return { error: ['Tempahan ini tidak boleh dibatalkan (sudah diambil atau sudah dibatalkan).', 'This booking cannot be cancelled (already picked up or already cancelled).'], values };
  }

  if (decision === 'approved' && request.kind === 'date_change') {
    const start = request.requested_starts_at ? new Date(request.requested_starts_at) : null;
    const end = request.requested_ends_at ? new Date(request.requested_ends_at) : null;
    if (!start || !end) return { error: INVALID_INPUT, values };
    const buffer = (bundle.vehicle?.prep_buffer_minutes ?? 0) * 60_000;
    const conflicts = await findConflicts(bundle.booking.vehicle_id, start, new Date(end.getTime() + buffer), id);
    if (conflicts.length) return { error: describeConflicts(conflicts, formatDateTime), values };
    const { error } = await db.rpc('move_booking', {
      p_booking_id: id,
      p_vehicle_id: bundle.booking.vehicle_id,
      p_starts_at: start.toISOString(),
      p_ends_at: end.toISOString(),
      p_actor: actor.id,
    });
    if (error) return { error: dbError(error), values };
    await ensureAgreementCurrent(id, actor);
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
  if (decision === 'approved' && request.kind === 'cancellation') {
    return { ok: ['Tempahan dibatalkan dan penyewa dimaklumkan. Bayaran balik TIDAK dibuat secara automatik: guna borang Bayaran balik jika perlu.', 'Booking cancelled and the renter told. NO refund was made automatically: use the Refund form if one is due.'] };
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
  // The car's own turnaround time, as move_booking uses.
  const buffer = (vehicle.prep_buffer_minutes ?? 0) * 60_000;
  const conflicts = await findConflicts(vehicle.id, start, new Date(end.getTime() + buffer), id);
  if (conflicts.length) return { error: describeConflicts(conflicts, formatDateTime), values };

  const { error } = await db.rpc('move_booking', {
    p_booking_id: id,
    p_vehicle_id: vehicle.id,
    p_starts_at: start.toISOString(),
    p_ends_at: end.toISOString(),
    p_actor: actor.id,
  });
  if (error) return { error: dbError(error), values };
  const ensured = await ensureAgreementCurrent(id, actor);
  refresh(id);
  revalidatePath('/admin/calendar');
  if (ensured === 'created') {
    return { ok: ['Tempahan dipindahkan. Perjanjian versi baharu dijana dan penyewa perlu menandatangani semula.', 'Booking moved. A new agreement version was generated and the renter must sign again.'] };
  }
  return { ok: ['Tempahan dipindahkan. Harga asal dikekalkan.', 'Booking moved. The original price is kept.'] };
}

/** Cancel a booking and free the unit. Any refund is a separate explicit action. */
export async function cancelBookingAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const id = bookingId(form);
  const reason = str(form, 'reason').slice(0, 2000);
  if (!id) return { error: INVALID_INPUT, values };
  if (reason.length < 3) return { error: ['Nyatakan sebab pembatalan. Penyewa akan nampak sebab ini.', 'Give a cancellation reason. The renter will see it.'], values };

  const db = createServiceClient();
  const { data: cancelled, error } = await db.rpc('cancel_booking', { p_booking_id: id, p_reason: reason, p_actor: actor.id });
  if (error) return { error: dbError(error), values };
  if (cancelled !== true) return { error: ['Tempahan ini tidak boleh dibatalkan (sudah diambil, dibatalkan atau tamat tempoh).', 'This booking cannot be cancelled (already picked up, cancelled or expired).'], values };
  const { data: booking } = await db.from('bookings').select('customer_email, locale').eq('id', id).single();
  if (booking) {
    await enqueueEmail({ dedupeKey: `booking_cancelled:${id}`, to: booking.customer_email, locale: booking.locale, template: 'booking_cancelled', bookingId: id, data: { reason } });
  }
  refresh(id);
  revalidatePath('/admin');
  revalidatePath('/admin/calendar');
  return { ok: ['Tempahan dibatalkan dan tarikh dilepaskan. Bayaran balik tidak dibuat secara automatik.', 'Booking cancelled and the dates released. No refund was made automatically.'] };
}
