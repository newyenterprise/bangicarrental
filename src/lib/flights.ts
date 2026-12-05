import 'server-only';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { enqueueEmail } from './email/outbox';
import type { Locale } from './i18n/config';
import { createServiceClient } from './supabase/server';
import { parseKlLocal } from './time';
import { flightArrivalIssue, normaliseFlightNumber, type PlaceKind } from './trip-rules';
import type { Booking } from './types';

/** Why a flight is refused: not a flight number, or a landing after the pickup or more than 12 hours before it. */
export type FlightIssue = 'invalid_flight_number' | 'after_pickup' | 'too_early';
export type FlightResult = 'updated' | 'too_late' | 'not_klia' | 'not_allowed' | FlightIssue;

/** The renter may correct the flight until this long before pickup. */
export const FLIGHT_CHANGE_CUTOFF_MS = 2 * 60 * 60 * 1000;

const isKlia = (place: PlaceKind | null | undefined) => place === 'klia_t1' || place === 'klia_t2';
const OPEN_STATUSES = ['confirmed', 'pending_payment'];

type FlightRow = Pick<
  Booking,
  'id' | 'renter_id' | 'host_id' | 'status' | 'rental_status' | 'starts_at' | 'pickup_place' | 'return_place' | 'flight_number' | 'flight_arrives_at' | 'return_flight_number'
>;
const FLIGHT_COLUMNS = 'id, renter_id, host_id, status, rental_status, starts_at, pickup_place, return_place, flight_number, flight_arrives_at, return_flight_number';

/** Whether the renter may still change the flight of this booking now: a KLIA pickup, open, more than 2 hours ahead. */
export function flightChangeOpen(b: Pick<Booking, 'status' | 'rental_status' | 'starts_at' | 'pickup_place'>, now: Date = new Date()): boolean {
  return (
    isKlia(b.pickup_place) &&
    OPEN_STATUSES.includes(b.status) &&
    b.rental_status === 'not_started' &&
    now.getTime() <= new Date(b.starts_at).getTime() - FLIGHT_CHANGE_CUTOFF_MS
  );
}

/**
 * The renter corrects the arriving flight of a KLIA pickup (and the departing flight of a KLIA return). Only the
 * booking's renter, only a confirmed or pending booking not picked up yet, and only until 2 hours before pickup. The
 * flight is checked as a new booking's is (tripIssue): a flight number, landing no later than the pickup and no
 * earlier than 12 hours before it; a departing flight number, when given for a KLIA return, must be one too.
 * flightArrivesAt is a datetime-local value in Kuala Lumpur time. The host is emailed each time (for the business's
 * own car the admin instead), and the audit log records the flight numbers and times only.
 */
export async function updateFlight(
  bookingId: string,
  user: SessionUser,
  input: { flightNumber: string; flightArrivesAt: string; returnFlightNumber?: string },
): Promise<FlightResult> {
  const db = createServiceClient();
  const { data, error } = await db.from('bookings').select(FLIGHT_COLUMNS).eq('id', bookingId).maybeSingle();
  const booking = data as FlightRow | null;
  if (error || !booking || booking.renter_id !== user.id) return 'not_allowed';
  if (!OPEN_STATUSES.includes(booking.status) || booking.rental_status !== 'not_started') return 'not_allowed';
  if (!isKlia(booking.pickup_place)) return 'not_klia';
  const now = new Date();
  const startsAt = new Date(booking.starts_at);
  if (!flightChangeOpen(booking, now)) return 'too_late';

  const flightNumber = normaliseFlightNumber(input.flightNumber ?? '');
  const arrives = parseKlLocal(input.flightArrivesAt);
  // An arrival time that cannot be read is asked for again with the flight number, as a missing flight is on booking.
  if (!flightNumber || !arrives) return 'invalid_flight_number';
  const timing = flightArrivalIssue(arrives, startsAt);
  if (timing) return timing;
  let returnFlight: string | null = null;
  if (isKlia(booking.return_place) && input.returnFlightNumber?.trim()) {
    returnFlight = normaliseFlightNumber(input.returnFlightNumber);
    if (!returnFlight) return 'invalid_flight_number';
  }

  const next = { flight_number: flightNumber, flight_arrives_at: arrives.toISOString(), return_flight_number: returnFlight };
  const before = { flight_number: booking.flight_number, flight_arrives_at: booking.flight_arrives_at, return_flight_number: booking.return_flight_number };
  const same =
    before.flight_number === next.flight_number &&
    before.return_flight_number === next.return_flight_number &&
    !!before.flight_arrives_at &&
    new Date(before.flight_arrives_at).getTime() === arrives.getTime();
  if (same) return 'updated';

  const updatedAt = now.toISOString();
  // Checked again in the write, so a booking cancelled, picked up or past the cutoff meanwhile is not changed.
  const { data: written, error: writeError } = await db
    .from('bookings')
    .update({ ...next, updated_at: updatedAt })
    .eq('id', booking.id)
    .eq('renter_id', user.id)
    .in('status', OPEN_STATUSES)
    .eq('rental_status', 'not_started')
    .in('pickup_place', ['klia_t1', 'klia_t2'])
    .gte('starts_at', new Date(now.getTime() + FLIGHT_CHANGE_CUTOFF_MS).toISOString())
    .select('id');
  if (writeError || !written?.length) return 'not_allowed';

  await audit({ actor: user, action: 'booking.flight_changed', bookingId: booking.id, entityType: 'booking', entityId: booking.id, metadata: { from: before, to: next } });

  // The host is told in their own language. The business's own car has no host account: the admin is told instead.
  const { data: host } = await db.from('hosts').select('is_business, user_id').eq('id', booking.host_id).maybeSingle();
  const business = !!(host as { is_business?: boolean } | null)?.is_business;
  let locale: Locale = 'ms';
  const hostUser = (host as { user_id?: string | null } | null)?.user_id;
  if (!business && hostUser) {
    const { data: profile } = await db.from('profiles').select('locale').eq('id', hostUser).maybeSingle();
    if ((profile as { locale?: string } | null)?.locale === 'en') locale = 'en';
  }
  await enqueueEmail({
    dedupeKey: `host_flight_changed:${booking.id}:${updatedAt}`,
    to: business ? 'admin' : 'host',
    locale,
    template: 'host_flight_changed',
    bookingId: booking.id,
    data: { flight_number: next.flight_number, flight_arrives_at: next.flight_arrives_at, return_flight_number: next.return_flight_number ?? '' },
  });
  return 'updated';
}
