import 'server-only';
import { computeBookingState, type BookingState } from './booking-state';
import { cancelBooking } from './cancellation';
import { REMINDER_NOTICE_HOURS, cancelAllowedFrom, deadlineAppliesToRenter, reminderKey, renterTurnSince, verificationDeadline, type QueuedReminder } from './deadline-rules';
import { listDriversForBookings } from './drivers';
import { enqueueEmail } from './email/outbox';
import { expiredPapers } from './handover-rules';
import { getSettings } from './settings';
import { createServiceClient } from './supabase/server';
import { klDateKey } from './time';
import type { Agreement, Booking, BookingDriver, DocumentRow, Vehicle } from './types';

const HOUR_MS = 3_600_000;

/** The renter is reminded once, when this many hours or fewer are left before the deadline. */
const REMINDER_HOURS = 24;
/** Bookings looked at per run and per step, oldest pickup first; the rest wait for the next minute. */
const BATCH = 50;

/** Why the booking was cancelled, as the renter and the owner read it: [Malay / English]. */
const DEADLINE_REASON = 'Pengesahan tidak dilengkapkan sebelum tarikh akhir / Verification was not completed by the deadline';
const EXPIRED_PAPERS_REASON = 'Cukai jalan atau insurans kereta telah tamat / The car’s road tax or insurance has expired';

// The rules that need no database live in deadline-rules.ts (the email templates use them too); they are exported from here as well.
export { canMarkNoShow, cancelAllowedFrom, deadlineAppliesToRenter, noShowFrom, renterOwes, renterTurnSince, verificationDeadline } from './deadline-rules';

type Candidate = Pick<Booking, 'id' | 'status' | 'payment_status' | 'rental_status' | 'starts_at' | 'ends_at' | 'paid_at' | 'created_at' | 'customer_email' | 'locale'>;
const CANDIDATE_COLUMNS = 'id, status, payment_status, rental_status, starts_at, ends_at, paid_at, created_at, customer_email, locale';

/** Failures are logged with the booking's id and a code, never a name, an address or an ID number. */
const failure = (step: string, bookingId: string, err: unknown) =>
  console.error(`[deadlines] ${step} failed`, bookingId, err instanceof Error ? err.message : 'error');

/**
 * Enforces the verification deadline on bookings paid online (not made by hand, not unpaid), made under the cancellation
 * rules (a booking made before them has no cancellation_policy and is left alone), whose pickup is still to come and
 * that are not ready for pickup.
 * The deadline is verificationDeadline's: never sooner than 3 hours after the payment, the last move, or the moment the
 * step the renter owes became theirs. Past the deadline, a booking
 * the renter still owes something on is cancelled (cancelBooking, as 'deadline': the renter's late cancellation under
 * the car's rule), and one waiting on the admin is flagged to the admin once instead. Within a day of the deadline, a
 * renter who owes something is reminded once for that deadline. Nobody is cancelled unless a reminder of the deadline
 * was queued at least 3 hours before (cancelAllowedFrom); past the deadline without one, the renter is reminded then
 * and cancelled 3 hours later if they still owe. A booking with a payment problem is never cancelled or reminded; at the
 * deadline the admin is flagged instead. Up to 50 bookings per run, oldest pickup first, each on its own: one
 * that fails is logged and the rest go on. Run before settlePendingCancellations so a cancellation made here is settled
 * in the same run. Returns how many were cancelled, alerted and reminded this run.
 */
export async function enforceVerificationDeadlines(now: Date = new Date()): Promise<{ cancelled: number; alerted: number; reminded: number }> {
  const result = { cancelled: 0, alerted: 0, reminded: 0 };
  const hours = (await getSettings()).verification_deadline_hours;
  const db = createServiceClient();

  // Anyone whose deadline is a day away or less has a pickup within hours + 24 hours at the latest (the deadline is never earlier).
  const { data, error } = await db
    .from('bookings')
    .select(CANDIDATE_COLUMNS)
    .eq('status', 'confirmed')
    .eq('rental_status', 'not_started')
    // Only what the renter paid online: a booking the admin made by hand, or one not paid, is the admin's to handle.
    .eq('source', 'online')
    .in('payment_status', ['paid', 'partially_refunded'])
    // Only bookings made under these rules (they carry their cancellation rule): one made before keeps the old
    // behaviour, with no automatic cancellation. And only a pickup still to come: a past one is the admin's to close.
    .not('cancellation_policy', 'is', null)
    .gt('starts_at', now.toISOString())
    .lte('starts_at', new Date(now.getTime() + (hours + REMINDER_HOURS) * HOUR_MS).toISOString())
    .order('starts_at', { ascending: true })
    .limit(BATCH);
  if (error) throw new Error(`bookings not loaded: ${error.code ?? 'error'}`);
  const bookings = (data ?? []) as Candidate[];
  if (bookings.length === 0) return result;

  const ids = bookings.map((b) => b.id);
  const [driversByBooking, agreementRows, movedAt] = await Promise.all([
    listDriversForBookings(ids),
    db.from('agreements').select('*').in('booking_id', ids).in('status', ['pending_signature', 'signed']),
    lastMovedAt(ids),
  ]);
  if (agreementRows.error) throw new Error('agreements not loaded');
  const driverIds = [...new Set([...driversByBooking.values()].flat().map((d) => d.id))];
  const documentRows = driverIds.length ? await db.from('documents').select('*').in('driver_id', driverIds).eq('status', 'active') : { data: [], error: null };
  if (documentRows.error) throw new Error('documents not loaded');

  // Each booking's deadline follows its dates and its steps: a moved booking, or one whose step became the renter's
  // late, has a new deadline, and with it a new alert and reminder.
  const checked: { booking: Candidate; drivers: BookingDriver[]; state: BookingState; deadline: Date }[] = [];
  for (const booking of bookings) {
    try {
      const drivers = driversByBooking.get(booking.id) ?? [];
      const agreement = ((agreementRows.data ?? []) as Agreement[]).find((a) => a.booking_id === booking.id) ?? null;
      const state = computeBookingState({ booking: booking as Booking, drivers, documents: (documentRows.data ?? []) as DocumentRow[], agreement });
      const deadline = verificationDeadline(
        new Date(booking.starts_at),
        new Date(booking.paid_at ?? booking.created_at),
        hours,
        movedAt.get(booking.id),
        renterTurnSince(state, drivers, agreement),
      );
      checked.push({ booking, drivers, state, deadline });
    } catch (err) {
      failure('verification deadline', booking.id, err);
    }
  }
  // The alerts and reminders already queued for these bookings, with when they were queued: one read for all of them.
  const queued = checked.length
    ? await db
        .from('email_outbox')
        .select('dedupe_key, booking_id, created_at')
        .in('booking_id', checked.map(({ booking }) => booking.id))
        .in('template', ['admin_verification_overdue', 'verification_reminder'])
    : { data: [], error: null };
  if (queued.error) throw new Error('queued emails not loaded');
  const queuedRows = (queued.data ?? []) as (QueuedReminder & { booking_id: string })[];
  const alreadyQueued = new Set(queuedRows.map((row) => row.dedupe_key));
  const remindRenter = async (booking: Candidate, deadline: Date) => {
    await enqueueEmail({ dedupeKey: reminderKey(booking.id, deadline), to: booking.customer_email, locale: booking.locale, template: 'verification_reminder', bookingId: booking.id, data: { deadline: deadline.toISOString() } });
    result.reminded += 1;
  };

  for (const { booking, drivers, state, deadline } of checked) {
    try {
      if (state.readyForPickup) continue;
      // A payment problem is the admin's, not the renter's: that booking is never cancelled or reminded, only flagged to the admin.
      const owes = deadlineAppliesToRenter(state, drivers);

      if (deadline.getTime() <= now.getTime()) {
        if (owes) {
          // Never cancelled without a reminder of this deadline queued at least 3 hours before. Without one (the step
          // became the renter's in a way not counted above, or the task did not run), the renter is reminded now, with
          // 3 hours from now as the time stated, and cancelled on a later run.
          const allowed = cancelAllowedFrom(booking.id, deadline, queuedRows.filter((row) => row.booking_id === booking.id));
          if (allowed === null) {
            await remindRenter(booking, new Date(now.getTime() + REMINDER_NOTICE_HOURS * HOUR_MS));
          } else if (allowed.getTime() <= now.getTime()) {
            const cancelled = await cancelBooking({ bookingId: booking.id, by: 'deadline', reason: DEADLINE_REASON, actor: null });
            if (cancelled.ok) result.cancelled += 1;
          }
        } else if (!alreadyQueued.has(alertKey(booking.id, deadline))) {
          await enqueueEmail({ dedupeKey: alertKey(booking.id, deadline), to: 'admin', locale: 'ms', template: 'admin_verification_overdue', bookingId: booking.id, data: { deadline: deadline.toISOString() } });
          result.alerted += 1;
        }
      } else if (owes && deadline.getTime() - now.getTime() <= REMINDER_HOURS * HOUR_MS && !alreadyQueued.has(reminderKey(booking.id, deadline))) {
        // The reminder is for the deadline that is enforced: a deadline pushed back by a late step gets its own,
        // even when the ordinary deadline has passed (it is then at most 3 hours away, so always within the day).
        await remindRenter(booking, deadline);
      }
    } catch (err) {
      failure('verification deadline', booking.id, err);
    }
  }
  return result;
}

/**
 * The alert is queued once per deadline, and so is the reminder (reminderKey): a booking that never moves gets exactly
 * one of each, and a booking moved to other dates has a new deadline and so gets its own.
 */
const alertKey = (bookingId: string, deadline: Date) => `admin_verification_overdue:${bookingId}:${deadline.toISOString()}`;

/**
 * When each booking's dates were last moved: the latest `booking.moved` entry, which move_booking writes for every
 * move (the admin's own move, an old request the admin approved, and a host's approval). A booking never moved has none.
 */
export async function lastMovedAt(bookingIds: string[]): Promise<Map<string, Date>> {
  const moved = new Map<string, Date>();
  if (bookingIds.length === 0) return moved;
  const { data, error } = await createServiceClient()
    .from('audit_log')
    .select('booking_id, created_at')
    .eq('action', 'booking.moved')
    .in('booking_id', bookingIds)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`moves not loaded: ${error.code ?? 'error'}`);
  // Newest first: the first entry of a booking is its latest move.
  for (const row of (data ?? []) as { booking_id: string; created_at: string }[]) {
    if (!moved.has(row.booking_id)) moved.set(row.booking_id, new Date(row.created_at));
  }
  return moved;
}

/**
 * When one booking was last moved, for a page that shows its deadline: null when it was never moved, and null too
 * when the moves cannot be read (logged with the booking's id only), so the page still shows, as for a booking not moved.
 */
export async function lastMoveOf(bookingId: string): Promise<Date | null> {
  try {
    return (await lastMovedAt([bookingId])).get(bookingId) ?? null;
  } catch (err) {
    failure('last move', bookingId, err);
    return null;
  }
}

type PaperBooking = Pick<Booking, 'id' | 'starts_at'> & { vehicles: Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'> | Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'>[] | null };

/**
 * Cancels confirmed bookings made under the cancellation rules (one made before them, with no cancellation_policy, is
 * left alone) that were not picked up and whose pickup time has arrived while the car's road tax or
 * insurance ran out before the pickup's date (Kuala Lumpur), the comparison the quote makes for the return date.
 * Cancelled with cancelBooking as 'expired_papers': the renter is refunded in full and the host answers for it. The
 * host and the admin are told by the emails cancelBooking queues. Up to 50 per run, oldest pickup first; one that fails
 * is logged and the rest go on. Returns how many were cancelled.
 */
export async function cancelForExpiredPapers(now: Date = new Date()): Promise<number> {
  const db = createServiceClient();
  const todayKey = klDateKey(now);
  // Only the cars with a paper that ran out before today can have such a booking; a paper's date is checked per booking below.
  const [roadTax, insurance] = await Promise.all([
    db.from('vehicles').select('id').lt('road_tax_expiry', todayKey),
    db.from('vehicles').select('id').lt('insurance_expiry', todayKey),
  ]);
  if (roadTax.error || insurance.error) throw new Error('cars with expired papers not loaded');
  const carIds = [...new Set([...(roadTax.data ?? []), ...(insurance.data ?? [])].map((row) => (row as { id: string }).id))];
  if (carIds.length === 0) return 0;

  const { data, error } = await db
    .from('bookings')
    .select('id, starts_at, vehicles(road_tax_expiry, insurance_expiry)')
    .eq('status', 'confirmed')
    .eq('rental_status', 'not_started')
    // Only bookings made under these rules (they carry their cancellation rule); one made before is never cancelled here.
    .not('cancellation_policy', 'is', null)
    .in('vehicle_id', carIds)
    .lte('starts_at', now.toISOString())
    .order('starts_at', { ascending: true })
    .limit(BATCH);
  if (error) throw new Error(`bookings not loaded: ${error.code ?? 'error'}`);

  let cancelled = 0;
  for (const booking of (data ?? []) as unknown as PaperBooking[]) {
    try {
      const car = Array.isArray(booking.vehicles) ? booking.vehicles[0] : booking.vehicles;
      if (!car || expiredPapers(car, klDateKey(booking.starts_at)).length === 0) continue;
      const result = await cancelBooking({ bookingId: booking.id, by: 'expired_papers', reason: EXPIRED_PAPERS_REASON, actor: null });
      if (result.ok) cancelled += 1;
    } catch (err) {
      failure('expired papers', booking.id, err);
    }
  }
  return cancelled;
}
