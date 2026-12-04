import 'server-only';
import { computeBookingState } from './booking-state';
import { cancelBooking } from './cancellation';
import { deadlineAppliesToRenter, verificationDeadline } from './deadline-rules';
import { listDriversForBookings } from './drivers';
import { enqueueEmail } from './email/outbox';
import { expiredPapers } from './handover-rules';
import { getSettings } from './settings';
import { createServiceClient } from './supabase/server';
import { klDateKey } from './time';
import type { Agreement, Booking, DocumentRow, Vehicle } from './types';

const HOUR_MS = 3_600_000;

/** The renter is reminded once, when this many hours or fewer are left before the deadline. */
const REMINDER_HOURS = 24;
/** Bookings looked at per run and per step, oldest pickup first; the rest wait for the next minute. */
const BATCH = 50;

/** Why the booking was cancelled, as the renter and the owner read it: [Malay / English]. */
const DEADLINE_REASON = 'Pengesahan tidak dilengkapkan sebelum tarikh akhir / Verification was not completed by the deadline';
const EXPIRED_PAPERS_REASON = 'Cukai jalan atau insurans kereta telah tamat / The car’s road tax or insurance has expired';

// The rules that need no database live in deadline-rules.ts (the email templates use them too); they are exported from here as well.
export { canMarkNoShow, deadlineAppliesToRenter, noShowFrom, renterOwes, verificationDeadline } from './deadline-rules';

type Candidate = Pick<Booking, 'id' | 'status' | 'payment_status' | 'rental_status' | 'starts_at' | 'ends_at' | 'paid_at' | 'created_at' | 'customer_email' | 'locale'>;
const CANDIDATE_COLUMNS = 'id, status, payment_status, rental_status, starts_at, ends_at, paid_at, created_at, customer_email, locale';

/** Failures are logged with the booking's id and a code, never a name, an address or an ID number. */
const failure = (step: string, bookingId: string, err: unknown) =>
  console.error(`[deadlines] ${step} failed`, bookingId, err instanceof Error ? err.message : 'error');

/**
 * Enforces the verification deadline on bookings paid online (not made by hand, not unpaid) that are not ready for pickup. Past the deadline, a booking
 * the renter still owes something on is cancelled (cancelBooking, as 'deadline': the renter's late cancellation under
 * the car's rule), and one waiting on the admin is flagged to the admin once instead. Within a day of the deadline, a
 * renter who owes something is reminded once. A booking with a payment problem is never cancelled or reminded; at the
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
    .lte('starts_at', new Date(now.getTime() + (hours + REMINDER_HOURS) * HOUR_MS).toISOString())
    .order('starts_at', { ascending: true })
    .limit(BATCH);
  if (error) throw new Error(`bookings not loaded: ${error.code ?? 'error'}`);
  const bookings = (data ?? []) as Candidate[];
  if (bookings.length === 0) return result;

  const ids = bookings.map((b) => b.id);
  const [driversByBooking, agreementRows, queued] = await Promise.all([
    listDriversForBookings(ids),
    db.from('agreements').select('*').in('booking_id', ids).in('status', ['pending_signature', 'signed']),
    db.from('email_outbox').select('dedupe_key').in('dedupe_key', ids.flatMap((id) => [alertKey(id), reminderKey(id)])),
  ]);
  if (agreementRows.error || queued.error) throw new Error('agreements or queued emails not loaded');
  const driverIds = [...new Set([...driversByBooking.values()].flat().map((d) => d.id))];
  const documentRows = driverIds.length ? await db.from('documents').select('*').in('driver_id', driverIds).eq('status', 'active') : { data: [], error: null };
  if (documentRows.error) throw new Error('documents not loaded');
  const alreadyQueued = new Set(((queued.data ?? []) as { dedupe_key: string }[]).map((row) => row.dedupe_key));

  for (const booking of bookings) {
    try {
      const drivers = driversByBooking.get(booking.id) ?? [];
      const state = computeBookingState({
        booking: booking as Booking,
        drivers,
        documents: (documentRows.data ?? []) as DocumentRow[],
        agreement: ((agreementRows.data ?? []) as Agreement[]).find((a) => a.booking_id === booking.id) ?? null,
      });
      if (state.readyForPickup) continue;
      const deadline = verificationDeadline(new Date(booking.starts_at), new Date(booking.paid_at ?? booking.created_at), hours);
      // A payment problem is the admin's, not the renter's: that booking is never cancelled or reminded, only flagged to the admin.
      const owes = deadlineAppliesToRenter(state, drivers);

      if (deadline.getTime() <= now.getTime()) {
        if (owes) {
          const cancelled = await cancelBooking({ bookingId: booking.id, by: 'deadline', reason: DEADLINE_REASON, actor: null });
          if (cancelled.ok) result.cancelled += 1;
        } else if (!alreadyQueued.has(alertKey(booking.id))) {
          await enqueueEmail({ dedupeKey: alertKey(booking.id), to: 'admin', locale: 'ms', template: 'admin_verification_overdue', bookingId: booking.id, data: { deadline: deadline.toISOString() } });
          result.alerted += 1;
        }
      } else if (owes && deadline.getTime() - now.getTime() <= REMINDER_HOURS * HOUR_MS && !alreadyQueued.has(reminderKey(booking.id))) {
        await enqueueEmail({ dedupeKey: reminderKey(booking.id), to: booking.customer_email, locale: booking.locale, template: 'verification_reminder', bookingId: booking.id, data: { deadline: deadline.toISOString() } });
        result.reminded += 1;
      }
    } catch (err) {
      failure('verification deadline', booking.id, err);
    }
  }
  return result;
}

const alertKey = (bookingId: string) => `admin_verification_overdue:${bookingId}`;
const reminderKey = (bookingId: string) => `verification_reminder:${bookingId}`;

type PaperBooking = Pick<Booking, 'id' | 'starts_at'> & { vehicles: Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'> | Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'>[] | null };

/**
 * Cancels confirmed bookings that were not picked up and whose pickup time has arrived while the car's road tax or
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
