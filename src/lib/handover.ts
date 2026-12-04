import 'server-only';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { GENERIC_ERROR, dbError, type FormState, type Msg } from './admin/form';
import { audit } from './audit';
import { getSessionUser, type SessionUser } from './auth';
import { isPaid } from './booking-state';
import { cancelBooking, previewCancellation, type CancelResult } from './cancellation';
import { canMarkNoShow, noShowFrom } from './deadlines';
import { scheduleDepositRelease } from './deposit';
import { enqueueEmail } from './email/outbox';
import { readHandoverNotes, writeHandoverNote } from './handover-notes';
import { recordReturnEarning } from './host/ledger';
import {
  MIN_HANDOVER_PHOTOS,
  PICKUP_BLOCKER_MESSAGE,
  hasEnoughPhotos,
  photosNeededMessage,
  pickupBlockers,
  type HandoverKind,
} from './handover-rules';
import { UUID } from './renter/data';
import { getSettings } from './settings';
import { createServiceClient } from './supabase/server';
import { formatDateTime, klDateKey } from './time';
import type { Booking, Handover } from './types';

export { MIN_HANDOVER_PHOTOS };

/**
 * Who records a handover. 'admin' may act on any booking; 'host' only on a booking whose car belongs to their
 * approved host account. An admin whose own host account owns the car acts as that host.
 */
export type HandoverActor = { user: SessionUser; role: 'admin' | 'host' };

export const HANDOVER_FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const READINGS_NEEDED: Msg = ['Masukkan bacaan odometer dan paras bahan api.', 'Enter the odometer reading and fuel level.'];
const CHANGED: Msg = ['Tempahan ini berubah sejak halaman dibuka. Muat semula dan cuba lagi.', 'This booking changed since the page was opened. Reload and try again.'];

type BookingRow = Pick<Booking, 'id' | 'host_id' | 'vehicle_id' | 'status' | 'payment_status' | 'rental_status' | 'handover_refused_at' | 'starts_at'>;
type Context = { booking: BookingRow; handovers: Handover[] };

/** True when this actor may record handovers for a booking of this host. Checked again on every write. */
async function mayHandle(hostId: string, actor: HandoverActor): Promise<boolean> {
  if (actor.role === 'admin') return actor.user.role === 'admin';
  const { data } = await createServiceClient().from('hosts').select('id').eq('user_id', actor.user.id).eq('status', 'approved').maybeSingle();
  return !!data && data.id === hostId;
}

async function loadContext(bookingId: string, actor: HandoverActor): Promise<Context | null> {
  if (!UUID.test(bookingId)) return null;
  const db = createServiceClient();
  const { data: booking } = await db
    .from('bookings')
    .select('id, host_id, vehicle_id, status, payment_status, rental_status, handover_refused_at, starts_at')
    .eq('id', bookingId)
    .maybeSingle();
  if (!booking || !(await mayHandle(booking.host_id, actor))) return null;
  const { data: handovers } = await db.from('handovers').select('*').eq('booking_id', bookingId);
  return { booking: booking as BookingRow, handovers: (handovers ?? []) as Handover[] };
}

/**
 * The signed-in person who may record handovers and photos for this booking, or null. Used by the photo
 * upload, which is not tied to the admin or the host area.
 */
export async function resolveHandoverActor(bookingId: string): Promise<HandoverActor | null> {
  if (!UUID.test(bookingId)) return null;
  const user = await getSessionUser();
  if (!user) return null;
  const db = createServiceClient();
  const { data: booking } = await db.from('bookings').select('host_id').eq('id', bookingId).maybeSingle();
  if (!booking) return null;
  const { data: host } = await db.from('hosts').select('user_id, status').eq('id', booking.host_id).maybeSingle();
  if (host && host.user_id === user.id && host.status === 'approved') return { user, role: 'host' };
  if (user.role === 'admin') return { user, role: 'admin' };
  return null;
}

/**
 * Paid, every linked driver approved with a licence valid until the return, and the current agreement signed:
 * the same rule as computeBookingState().readyForPickup, read without the drivers' or documents' details.
 */
async function readyForPickup(booking: BookingRow): Promise<boolean> {
  if (booking.status !== 'confirmed' || !isPaid(booking)) return false;
  const db = createServiceClient();
  const [drivers, signed] = await Promise.all([
    db.rpc('booking_drivers_ready', { p_booking_id: booking.id }),
    db.from('agreements').select('id').eq('booking_id', booking.id).eq('status', 'signed').limit(1),
  ]);
  if (drivers.error || signed.error) return false;
  return drivers.data === true && (signed.data?.length ?? 0) > 0;
}

function refresh(bookingId: string): void {
  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath('/admin');
  revalidatePath(`/host/bookings/${bookingId}`);
  revalidatePath('/host/bookings');
  revalidatePath(`/bookings/${bookingId}`);
}

/**
 * Starts the clock on an online deposit once the car is back, or holds it when the return had a problem.
 * Best effort: the return stands either way, and the admin can still release or hold the deposit by hand.
 */
async function afterReturn(bookingId: string, problem: boolean): Promise<void> {
  try {
    await scheduleDepositRelease(bookingId, problem);
  } catch (err) {
    console.error('[handover] deposit release not scheduled', bookingId, err instanceof Error ? err.message : 'error');
  }
}

/** The latest problem note of a return, for the admin's email. A note that cannot be read leaves the email without it. */
async function problemNoteOf(bookingId: string): Promise<string> {
  try {
    return (await readHandoverNotes(bookingId)).problem ?? '';
  } catch {
    return '';
  }
}

async function queueReturnProblem(bookingId: string, note: string): Promise<void> {
  await enqueueEmail({
    dedupeKey: `return_problem:${bookingId}`,
    to: 'admin',
    locale: 'ms',
    template: 'admin_return_problem',
    bookingId,
    data: { note },
  });
}

const Readings = z.object({
  bookingId: z.string().uuid(),
  kind: z.enum(['pickup', 'return']),
  mileageKm: z.number().int().min(0).max(2_000_000),
  fuelEighths: z.number().int().min(0).max(8),
  notes: z.string(),
  problem: z.boolean().optional(),
  problemNote: z.string().optional(),
});

/**
 * Creates or corrects the readings of a pickup or return (odometer, fuel, notes; a return can be marked as
 * having a problem). It never changes the rental status: that is confirmHandover. A confirmed record can
 * still be corrected; the correction is audited and it stays confirmed.
 */
export async function saveHandoverReadings(
  input: { bookingId: string; kind: HandoverKind; mileageKm: number; fuelEighths: number; notes: string; problem?: boolean; problemNote?: string },
  actor: HandoverActor,
): Promise<FormState> {
  const parsed = Readings.safeParse(input);
  if (!parsed.success) return { error: READINGS_NEEDED };
  const { bookingId, kind, mileageKm, fuelEighths } = parsed.data;
  const ctx = await loadContext(bookingId, actor);
  if (!ctx) return { error: HANDOVER_FORBIDDEN };
  const { booking, handovers } = ctx;

  const problem = kind === 'return' && parsed.data.problem === true;
  const problemNote = problem ? (parsed.data.problemNote ?? '').trim().slice(0, 2000) : '';
  if (problem && problemNote.length < 3) {
    return { error: ['Terangkan masalahnya supaya admin boleh bertindak.', 'Describe the problem so the admin can act on it.'] };
  }
  const pickup = handovers.find((h) => h.kind === 'pickup');
  if (kind === 'return' && pickup?.mileage_km != null && mileageKm < pickup.mileage_km) {
    return { error: ['Odometer pulang tidak boleh kurang daripada semasa ambil.', 'The return odometer cannot be lower than at pickup.'] };
  }
  // The problem note is kept in handover_notes, which the renter cannot read; the handover only says there is one.
  const record = {
    mileage_km: mileageKm,
    fuel_eighths: fuelEighths,
    notes: parsed.data.notes.trim().slice(0, 4000),
    ...(kind === 'return' ? { problem } : {}),
  };
  const metadata = { mileage_km: mileageKm, fuel_eighths: fuelEighths, problem, by: actor.role };
  const db = createServiceClient();
  /**
   * Stores the problem note when it is new or changed. Written before the handover is flagged: a note without the flag
   * is harmless (and the same text is not written again), while a flag without its note would, on a retry after the
   * note failed, look already marked and skip holding the deposit.
   */
  const keepProblemNote = async (): Promise<FormState | null> => {
    if (!problem) return null;
    let latest: string | null;
    try {
      latest = (await readHandoverNotes(bookingId)).problem;
    } catch {
      return { error: GENERIC_ERROR };
    }
    if (latest === problemNote) return null;
    const { error } = await writeHandoverNote({ bookingId, kind: 'problem', note: problemNote, by: actor.user.id });
    return error ? { error: dbError(error) } : null;
  };

  const existing = handovers.find((h) => h.kind === kind);
  if (existing) {
    const noteFailed = await keepProblemNote();
    if (noteFailed) return noteFailed;
    const { error } = await db.from('handovers').update(record).eq('id', existing.id);
    if (error) return { error: dbError(error) };
    await audit({ actor: actor.user, action: `handover.${kind}_updated`, bookingId, entityType: 'handover', entityId: existing.id, metadata });
    // A problem marked after the return was confirmed still reaches the admin (once). Newly marked, it also holds
    // the deposit; a later correction of the same record does not hold again a deposit the admin has released.
    if (problem && existing.completed_at) {
      await queueReturnProblem(bookingId, problemNote);
      if (!existing.problem) await afterReturn(bookingId, true);
    }
    refresh(bookingId);
    return { ok: ['Bacaan dikemas kini.', 'Readings updated.'] };
  }

  if (kind === 'pickup') {
    if (booking.status !== 'confirmed') return { error: ['Hanya tempahan yang disahkan boleh diserahkan.', 'Only a confirmed booking can be handed over.'] };
    if (booking.rental_status !== 'not_started') return { error: ['Kereta ini sudah direkodkan sebagai diambil.', 'This car is already recorded as picked up.'] };
  } else if (booking.rental_status !== 'picked_up') {
    return { error: ['Sahkan pengambilan dahulu sebelum pemulangan.', 'Confirm the pickup before the return.'] };
  }

  const noteFailed = await keepProblemNote();
  if (noteFailed) return noteFailed;
  const { data: created, error } = await db
    .from('handovers')
    .insert({ booking_id: bookingId, kind, ...record, recorded_by: actor.user.id })
    .select('id')
    .single();
  // A unique violation means someone else saved this record a moment ago.
  if (error || !created) return { error: error?.code === '23505' ? CHANGED : dbError(error) };
  await audit({ actor: actor.user, action: `handover.${kind}_recorded`, bookingId, entityType: 'handover', entityId: created.id, metadata });
  refresh(bookingId);
  return {
    ok: [
      `Bacaan disimpan. Tambah sekurang-kurangnya ${MIN_HANDOVER_PHOTOS} gambar keadaan, kemudian sahkan.`,
      `Readings saved. Add at least ${MIN_HANDOVER_PHOTOS} condition photos, then confirm.`,
    ],
  };
}

/**
 * Confirms a recorded pickup or return: needs at least four photos on the record. A pickup also needs the
 * booking ready (paid, drivers ready, agreement signed) and the car's road tax and insurance not expired today
 * (Kuala Lumpur). Sets completed_at and moves the rental status. A return with a problem tells the admin and
 * holds a deposit paid online; a return without one schedules that deposit's release. A return also records what
 * a community host earned from the booking.
 */
export async function confirmHandover(input: { bookingId: string; kind: HandoverKind }, actor: HandoverActor): Promise<FormState> {
  const { bookingId, kind } = input;
  if (kind !== 'pickup' && kind !== 'return') return { error: READINGS_NEEDED };
  const ctx = await loadContext(bookingId, actor);
  if (!ctx) return { error: HANDOVER_FORBIDDEN };
  const { booking, handovers } = ctx;
  const record = handovers.find((h) => h.kind === kind);
  if (!record) return { error: ['Simpan bacaan dahulu.', 'Save the readings first.'] };
  if (record.completed_at) return { warn: ['Ini sudah disahkan.', 'This is already confirmed.'] };

  const db = createServiceClient();
  const { count, error: countError } = await db.from('handover_photos').select('id', { count: 'exact', head: true }).eq('handover_id', record.id);
  if (countError) return { error: dbError(countError) };
  if (!hasEnoughPhotos(count ?? 0)) return { error: photosNeededMessage(count ?? 0) };

  const from = kind === 'pickup' ? 'not_started' : 'picked_up';
  const to = kind === 'pickup' ? 'picked_up' : 'returned';
  if (booking.rental_status !== from) {
    return {
      error:
        kind === 'pickup'
          ? ['Kereta ini sudah direkodkan sebagai diambil.', 'This car is already recorded as picked up.']
          : ['Sahkan pengambilan dahulu sebelum pemulangan.', 'Confirm the pickup before the return.'],
    };
  }
  if (kind === 'pickup') {
    const { data: vehicle } = await db.from('vehicles').select('road_tax_expiry, insurance_expiry').eq('id', booking.vehicle_id).maybeSingle();
    if (!vehicle) return { error: dbError({ message: 'VEHICLE_NOT_FOUND' }) };
    const blockers = pickupBlockers({ ready: await readyForPickup(booking), vehicle, todayKey: klDateKey(new Date()) });
    if (blockers.length) {
      const messages = blockers.map((b) => PICKUP_BLOCKER_MESSAGE[b]);
      return { error: [messages.map((m) => m[0]).join('\n'), messages.map((m) => m[1]).join('\n')] };
    }
  }

  const now = new Date().toISOString();
  const { data: marked, error: markError } = await db.from('handovers').update({ completed_at: now }).eq('id', record.id).is('completed_at', null).select('id');
  if (markError) return { error: dbError(markError) };
  if (!marked?.length) return { warn: ['Ini sudah disahkan.', 'This is already confirmed.'] };
  const { data: moved, error: moveError } = await db
    .from('bookings')
    .update({ rental_status: to, updated_at: now })
    .eq('id', bookingId)
    // Still confirmed: a booking cancelled while the form was open is never handed over.
    .eq('status', 'confirmed')
    .eq('rental_status', from)
    .select('id');
  if (moveError || !moved?.length) {
    // The booking moved on in the meantime: leave the record unconfirmed, as it was.
    await db.from('handovers').update({ completed_at: null }).eq('id', record.id);
    return { error: moveError ? dbError(moveError) : CHANGED };
  }

  await audit({
    actor: actor.user,
    action: `handover.${kind}`,
    bookingId,
    entityType: 'handover',
    entityId: record.id,
    metadata: { mileage_km: record.mileage_km, fuel_eighths: record.fuel_eighths, photos: count, problem: record.problem, by: actor.role },
  });
  if (kind === 'return') {
    if (record.problem) await queueReturnProblem(bookingId, await problemNoteOf(bookingId));
    await afterReturn(bookingId, record.problem);
    // The host's earning is owed once the car is back, problem or not; a failure is caught up by the scheduled task.
    await recordReturnEarning(bookingId);
  }
  refresh(bookingId);
  if (kind === 'pickup') return { ok: ['Pengambilan disahkan. Kereta kini sedang disewa.', 'Pickup confirmed. The car is now on rental.'] };
  return record.problem
    ? { ok: ['Pemulangan disahkan. Admin dimaklumkan tentang masalah itu.', 'Return confirmed. The admin has been told about the problem.'] }
    : { ok: ['Pemulangan disahkan.', 'Return confirmed.'] };
}

/**
 * Records that the car cannot be handed over (for example the renter's licence does not match). Only before
 * pickup and only once. It tells the admin and changes nothing else: cancelling or refunding is the admin's
 * decision, with the booking page's own tools.
 */
export async function refuseHandover(input: { bookingId: string; note: string }, actor: HandoverActor): Promise<FormState> {
  const note = input.note.trim().slice(0, 2000);
  if (note.length < 3) return { error: ['Terangkan mengapa kereta tidak dapat diserahkan.', 'Explain why the car cannot be handed over.'] };
  const ctx = await loadContext(input.bookingId, actor);
  if (!ctx) return { error: HANDOVER_FORBIDDEN };
  const { booking } = ctx;
  const already: FormState = { warn: ['Perkara ini sudah direkodkan.', 'This was already recorded.'] };
  if (booking.handover_refused_at) return already;
  const notBeforePickup: FormState = { error: ['Ini hanya boleh direkodkan sebelum kereta diambil.', 'This can only be recorded before the car is picked up.'] };
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') return notBeforePickup;

  const db = createServiceClient();
  const { data: updated, error } = await db
    .from('bookings')
    .update({ handover_refused_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', booking.id)
    .eq('status', 'confirmed')
    .eq('rental_status', 'not_started')
    .is('handover_refused_at', null)
    .select('id');
  if (error) return { error: dbError(error) };
  if (!updated?.length) {
    // Either someone recorded it first, or the booking was cancelled or picked up meanwhile.
    const { data: current } = await db.from('bookings').select('handover_refused_at').eq('id', booking.id).maybeSingle();
    return current?.handover_refused_at ? already : notBeforePickup;
  }
  // The reason is kept where the renter cannot read it. The refusal stands even if the note is not stored: the admin's
  // email below carries it too.
  const { error: noteError } = await writeHandoverNote({ bookingId: booking.id, kind: 'refused', note, by: actor.user.id });
  if (noteError) console.error('[handover] refusal note not stored', booking.id, noteError.code);
  await audit({ actor: actor.user, action: 'handover.refused', bookingId: booking.id, entityType: 'booking', entityId: booking.id, metadata: { by: actor.role } });
  await enqueueEmail({
    dedupeKey: `handover_refused:${booking.id}`,
    to: 'admin',
    locale: 'ms',
    template: 'admin_handover_refused',
    bookingId: booking.id,
    data: { note, by: actor.role },
  });
  refresh(booking.id);
  return {
    ok: [
      'Direkodkan. Admin dimaklumkan dan akan memutuskan langkah seterusnya; tempahan tidak dibatalkan secara automatik.',
      'Recorded. The admin has been told and will decide what happens next; the booking is not cancelled automatically.',
    ],
  };
}

/** How a booking the renter did not take the car for is settled: as a no-show (the rule's last tier), or refunded in full. */
export type UnattendedChoice = 'no_show' | 'admin_full';

export type UnattendedResult = { ok: true; done: Extract<CancelResult, { ok: true }> } | { ok: false; error: Msg };

const UNATTENDED_CLOSED: Msg = ['Tempahan ini tidak lagi boleh dibatalkan.', 'This booking can no longer be cancelled.'];
const UNATTENDED_CHANGED: Msg = [
  'Jumlah telah berubah sejak halaman ini dipaparkan. Muat semula halaman, semak jumlah baharu dan cuba lagi.',
  'The amounts changed since this page was shown. Reload the page, check the new amounts and try again.',
];
const UNATTENDED_REFUSED_BY_HOST: Msg = [
  'Anda telah merekodkan bahawa kereta tidak dapat diserahkan. Admin akan memutuskan langkah seterusnya.',
  'You recorded that the car could not be handed over. The admin will decide what happens next.',
];
/** What the renter reads as the owner's note in the cancellation email. */
const NO_SHOW_REASON = 'Penyewa tidak hadir untuk mengambil kereta / The renter did not come for the car';
const REFUSED_REASON = 'Kereta tidak dapat diserahkan kepada penyewa / The car could not be handed over to the renter';

/**
 * Closes a booking whose car was not taken: the host (or an admin) marks a no-show, or the admin settles a handover the
 * host refused. A no-show is allowed only once the wait after the pickup time has passed (canMarkNoShow, the server's
 * clock), except that the admin may treat a refused handover as a no-show at once. A host may not mark a no-show after
 * refusing the handover: that waits for the admin. 'admin_full' (everything refunded) is for the admin, on a refused
 * handover only. The amounts the actor was shown (in sen, as text) are sent back and compared with what cancelBooking would do now: when
 * they differ nothing is cancelled. What each side gets is left to cancelBooking and cancellationOutcome.
 */
export async function settleUnattended(
  input: { bookingId: string; by: UnattendedChoice; shown: { refund: string; earning: string } },
  actor: HandoverActor,
): Promise<UnattendedResult> {
  const { bookingId, by } = input;
  const ctx = await loadContext(bookingId, actor);
  if (!ctx) return { ok: false, error: HANDOVER_FORBIDDEN };
  const { booking } = ctx;
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') return { ok: false, error: UNATTENDED_CLOSED };

  const refused = !!booking.handover_refused_at;
  if (by === 'admin_full' && (actor.role !== 'admin' || !refused)) return { ok: false, error: HANDOVER_FORBIDDEN };
  if (by === 'no_show') {
    if (refused && actor.role !== 'admin') return { ok: false, error: UNATTENDED_REFUSED_BY_HOST };
    if (!refused) {
      const waitMinutes = (await getSettings()).no_show_wait_minutes;
      if (!canMarkNoShow(booking, new Date(), waitMinutes)) {
        const from = noShowFrom(new Date(booking.starts_at), waitMinutes);
        return {
          ok: false,
          error: [
            `Penyewa hanya boleh ditanda tidak hadir selepas ${formatDateTime(from, 'ms')}.`,
            `The renter can only be marked a no-show after ${formatDateTime(from, 'en')}.`,
          ],
        };
      }
    }
  }

  const preview = await previewCancellation(bookingId, by);
  if (!preview.ok) return { ok: false, error: preview.code === 'failed' ? GENERIC_ERROR : UNATTENDED_CLOSED };
  if (input.shown.refund !== String(preview.refunds.totalSen) || input.shown.earning !== String(preview.outcome.hostEarningSen)) {
    return { ok: false, error: UNATTENDED_CHANGED };
  }

  const done = await cancelBooking({ bookingId, by, reason: refused ? REFUSED_REASON : NO_SHOW_REASON, actor: actor.user });
  if (!done.ok) return { ok: false, error: done.code === 'failed' ? GENERIC_ERROR : UNATTENDED_CLOSED };
  await audit({
    actor: actor.user,
    action: by === 'no_show' ? 'booking.no_show_marked' : 'booking.refused_handover_refunded',
    bookingId,
    entityType: 'booking',
    entityId: bookingId,
    metadata: { by: actor.role, handover_refused: refused, refund_sen: done.refunds.totalSen, host_earning_sen: done.outcome.hostEarningSen },
  });
  refresh(bookingId);
  revalidatePath('/admin/calendar');
  revalidatePath('/host/earnings');
  return { ok: true, done };
}

/** Turns a submitted handover form into the readings input. Missing numbers fail validation in saveHandoverReadings. */
export function readingsFromForm(form: FormData, bookingId: string, kind: HandoverKind) {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value.trim() : '';
  };
  const number = (name: string) => (text(name) === '' ? Number.NaN : Number(text(name)));
  return {
    bookingId,
    kind,
    mileageKm: number('mileage_km'),
    fuelEighths: number('fuel_eighths'),
    notes: text('notes'),
    problem: form.get('problem') === 'on',
    problemNote: text('problem_note'),
  };
}
