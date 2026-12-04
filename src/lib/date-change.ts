import 'server-only';
import { revalidatePath } from 'next/cache';
import { findConflicts, type Conflict } from './admin/data';
import { GENERIC_ERROR, INVALID_INPUT, type FormState, type Msg } from './admin/form';
import { ensureAgreementCurrent } from './agreements';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { DATE_CHANGE_MESSAGE, DATE_CHANGE_REASON_MAX, DATE_CHANGE_REASON_MIN, dateChangeRefusal } from './date-change-rules';
import { enqueueEmail } from './email/outbox';
import { getSettings } from './settings';
import { createServiceClient } from './supabase/server';
import type { Booking, BookingRequest, Vehicle } from './types';

/**
 * Moving a confirmed booking to the dates a renter asked for, on the same car. The admin's decision on an old request
 * and the host's (or an admin's) decision on a new one both go through moveToRequestedDates, so the conflict check,
 * the move and the new agreement cannot drift apart. decideDateChange is the whole decision the host makes.
 */

type AgreementResult = Awaited<ReturnType<typeof ensureAgreementCurrent>>;

export type MoveResult =
  | { ok: true; agreement: AgreementResult }
  | { ok: false; reason: 'conflict'; conflicts: Conflict[] }
  | { ok: false; reason: 'failed'; error: { message?: string; code?: string } };

/**
 * Checks the car is free on the new dates (with its own turnaround time after the return), moves the booking with
 * move_booking, and makes sure the agreement matches the new dates (a signed one is superseded and the renter signs
 * again). Nothing is changed when the car is busy. The price is not touched: the booking keeps what was quoted.
 */
export async function moveToRequestedDates(input: {
  bookingId: string;
  vehicleId: string;
  prepBufferMinutes: number;
  start: Date;
  end: Date;
  actor: SessionUser;
}): Promise<MoveResult> {
  const { bookingId, vehicleId, prepBufferMinutes, start, end, actor } = input;
  const conflicts = await findConflicts(vehicleId, start, new Date(end.getTime() + prepBufferMinutes * 60_000), bookingId);
  if (conflicts.length) return { ok: false, reason: 'conflict', conflicts };
  const { error } = await createServiceClient().rpc('move_booking', {
    p_booking_id: bookingId,
    p_vehicle_id: vehicleId,
    p_starts_at: start.toISOString(),
    p_ends_at: end.toISOString(),
    p_actor: actor.id,
  });
  if (error) return { ok: false, reason: 'failed', error };
  return { ok: true, agreement: await ensureAgreementCurrent(bookingId, actor) };
}

const ALREADY_DECIDED: Msg = ['Permintaan ini sudah diputuskan.', 'This request was already decided.'];
const REASON_RULE: Msg = [
  `Tulis sebab menolak: sekurang-kurangnya ${DATE_CHANGE_REASON_MIN} dan paling banyak ${DATE_CHANGE_REASON_MAX} aksara. Penyewa akan membacanya dalam emel.`,
  `Write the reason for declining: at least ${DATE_CHANGE_REASON_MIN} and at most ${DATE_CHANGE_REASON_MAX} characters. The renter reads it in an email.`,
];

/**
 * The host's (or an admin's) decision on a renter's date-change request. The caller has checked who `actor` is and that
 * the booking is the host's own; this checks the request belongs to the booking and is still pending, and that the
 * booking can still move to exactly the dates asked for: confirmed and not picked up, the same number of rental days,
 * the new pickup ahead of the lead time, the car's papers valid on the new return date and the car free. An approval
 * moves the booking and tells the renter; a decline needs a reason (10 to 500 characters) that the renter reads in the
 * outcome email. The admin is not emailed; the audit log says who decided.
 */
export async function decideDateChange(input: {
  bookingId: string;
  requestId: string;
  decision: 'approved' | 'declined';
  reason: string;
  actor: SessionUser;
  by: 'host' | 'admin';
}): Promise<FormState> {
  const { bookingId, requestId, decision, actor, by } = input;
  const reason = input.reason.trim();
  const db = createServiceClient();

  const { data: requestRow } = await db.from('booking_requests').select('*').eq('id', requestId).maybeSingle();
  const request = requestRow as BookingRequest | null;
  if (!request || request.booking_id !== bookingId || request.kind !== 'date_change') return { error: INVALID_INPUT };
  if (request.status !== 'pending') return { warn: ALREADY_DECIDED };
  if (decision === 'declined' && (reason.length < DATE_CHANGE_REASON_MIN || reason.length > DATE_CHANGE_REASON_MAX)) return { error: REASON_RULE };

  const { data: bookingRow } = await db.from('bookings').select('*').eq('id', bookingId).maybeSingle();
  const booking = bookingRow as Booking | null;
  if (!booking) return { error: INVALID_INPUT };

  const start = request.requested_starts_at ? new Date(request.requested_starts_at) : null;
  const end = request.requested_ends_at ? new Date(request.requested_ends_at) : null;
  let vehicle = null as Pick<Vehicle, 'id' | 'prep_buffer_minutes' | 'road_tax_expiry' | 'insurance_expiry'> | null;
  if (decision === 'approved') {
    if (!start || !end) return { error: INVALID_INPUT };
    const { data: vehicleRow } = await db.from('vehicles').select('id, prep_buffer_minutes, road_tax_expiry, insurance_expiry').eq('id', booking.vehicle_id).maybeSingle();
    vehicle = vehicleRow as typeof vehicle;
    if (!vehicle) return { error: INVALID_INPUT };

    // The rules are checked again now, not as they were when the renter asked.
    const refusal = dateChangeRefusal({ booking, vehicle, start, end, now: new Date(), leadTimeHours: (await getSettings()).lead_time_hours });
    if (refusal) return { error: DATE_CHANGE_MESSAGE[refusal] };
  }

  // Only the first decision counts, and it is claimed before anything moves: a decline that arrives while an approval
  // is moving the booking finds the request taken and changes nothing, so the renter is never told two things.
  const { data: claimed, error: claimError } = await db
    .from('booking_requests')
    .update({ status: decision, admin_response: decision === 'declined' ? reason : null, decided_by: actor.id, decided_at: new Date().toISOString() })
    .eq('id', request.id)
    .eq('status', 'pending')
    .select('id');
  if (claimError) return { error: GENERIC_ERROR };
  if (!claimed?.length) return { warn: ALREADY_DECIDED };

  let agreement: AgreementResult = 'unchanged';
  if (decision === 'approved' && vehicle && start && end) {
    // A move that is refused or fails gives the request back, still pending, so the host can decline it or try again.
    const release = () =>
      db
        .from('booking_requests')
        .update({ status: 'pending', admin_response: null, decided_by: null, decided_at: null })
        .eq('id', request.id)
        .eq('status', 'approved');
    let moved: MoveResult;
    try {
      moved = await moveToRequestedDates({ bookingId, vehicleId: vehicle.id, prepBufferMinutes: vehicle.prep_buffer_minutes ?? 0, start, end, actor });
    } catch (err) {
      await release();
      throw err;
    }
    if (!moved.ok) {
      await release();
      return { error: moved.reason === 'conflict' ? DATE_CHANGE_MESSAGE.conflict : GENERIC_ERROR };
    }
    agreement = moved.agreement;
  }

  await audit({
    actor,
    action: `request.${decision}`,
    bookingId,
    entityType: 'booking_request',
    entityId: request.id,
    metadata: {
      kind: 'date_change',
      decided_by: by,
      from: { starts_at: booking.starts_at, ends_at: booking.ends_at },
      to: { starts_at: request.requested_starts_at, ends_at: request.requested_ends_at },
      ...(decision === 'declined' ? { reason } : {}),
    },
  });
  await enqueueEmail({
    dedupeKey: `request_outcome:${request.id}`,
    to: booking.customer_email,
    locale: booking.locale,
    template: 'request_outcome',
    bookingId,
    data: { kind: 'date_change', status: decision, response: decision === 'declined' ? reason : '' },
  });

  for (const path of [`/host/bookings/${bookingId}`, '/host/bookings', `/bookings/${bookingId}`, `/admin/bookings/${bookingId}`, '/admin', '/admin/calendar']) revalidatePath(path);
  if (decision === 'declined') return { ok: ['Permintaan ditolak dan penyewa dimaklumkan dengan sebab anda.', 'Request declined and the renter told your reason.'] };
  return {
    ok:
      agreement === 'created'
        ? ['Tarikh ditukar dan penyewa dimaklumkan. Harga asal dikekalkan. Perjanjian baharu dijana dan penyewa perlu menandatangani semula.', 'Dates changed and the renter told. The original price is kept. A new agreement was generated and the renter must sign again.']
        : ['Tarikh ditukar dan penyewa dimaklumkan. Harga asal dikekalkan.', 'Dates changed and the renter told. The original price is kept.'],
  };
}
