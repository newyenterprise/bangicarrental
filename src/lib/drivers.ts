import 'server-only';
import { getSessionUser, type SessionUser } from './auth';
import type { Locale } from './i18n/config';
import { UUID } from './renter/data';
import { createServiceClient } from './supabase/server';
import type { BookingDriver, Driver } from './types';

export { licenceCovers } from './booking-state';

/** A booking can have at most this many drivers, the account holder included. */
export const MAX_BOOKING_DRIVERS = 4;

/**
 * For server actions and route handlers: the signed-in user plus a driver that
 * belongs to their account. The ownership check is explicit here because
 * writes use the service role afterwards. Null when not signed in or not theirs.
 */
export async function getOwnedDriver(driverId: string): Promise<{ user: SessionUser; driver: Driver } | null> {
  if (!UUID.test(driverId)) return null;
  const user = await getSessionUser();
  if (!user) return null;
  const { data } = await createServiceClient().from('drivers').select('*').eq('id', driverId).eq('owner_id', user.id).maybeSingle();
  if (!data) return null;
  return { user, driver: data as Driver };
}

/** The account's drivers: the account holder first, then in the order they were added. */
export async function listAccountDrivers(userId: string): Promise<Driver[]> {
  const { data, error } = await createServiceClient()
    .from('drivers')
    .select('*')
    .eq('owner_id', userId)
    .order('is_self', { ascending: false })
    .order('created_at');
  if (error) throw new Error('Could not load drivers');
  return (data ?? []) as Driver[];
}

type LinkRow = { is_primary: boolean; created_at: string; drivers: Driver | Driver[] | null };

/**
 * The drivers linked to a booking, the main driver first. Callers check that the
 * booking may be seen before calling this (it reads with the service role).
 */
export async function listBookingDrivers(bookingId: string): Promise<BookingDriver[]> {
  const { data, error } = await createServiceClient()
    .from('booking_drivers')
    .select('is_primary, created_at, drivers(*)')
    .eq('booking_id', bookingId)
    .order('is_primary', { ascending: false })
    .order('created_at');
  if (error) throw new Error('Could not load booking drivers');
  return ((data ?? []) as LinkRow[]).flatMap((row) => {
    const driver = Array.isArray(row.drivers) ? row.drivers[0] : row.drivers;
    return driver ? [{ ...driver, is_primary: row.is_primary, linked_at: row.created_at }] : [];
  });
}

/** Linked drivers for several bookings at once, keyed by booking id, main driver first. */
export async function listDriversForBookings(bookingIds: string[]): Promise<Map<string, BookingDriver[]>> {
  const map = new Map<string, BookingDriver[]>();
  if (bookingIds.length === 0) return map;
  const { data, error } = await createServiceClient()
    .from('booking_drivers')
    .select('booking_id, is_primary, created_at, drivers(*)')
    .in('booking_id', bookingIds)
    .order('is_primary', { ascending: false })
    .order('created_at');
  if (error) throw new Error('Could not load booking drivers');
  for (const row of (data ?? []) as (LinkRow & { booking_id: string })[]) {
    const driver = Array.isArray(row.drivers) ? row.drivers[0] : row.drivers;
    if (!driver) continue;
    map.set(row.booking_id, [...(map.get(row.booking_id) ?? []), { ...driver, is_primary: row.is_primary, linked_at: row.created_at }]);
  }
  return map;
}

/**
 * A driver's details and documents can be changed at any time except while they
 * are driving on a rental in progress. Changing an approved driver withdraws the
 * approval (see withdrawReview). A driver with no account cannot be changed.
 */
export function driverEditable(driver: Driver, onActiveRental: boolean): boolean {
  return driver.owner_id !== null && !onActiveRental;
}

/** True while the driver is on a booking whose car has been picked up and not returned. */
export async function driverOnActiveRental(driverId: string): Promise<boolean> {
  const { data, error } = await createServiceClient()
    .from('booking_drivers')
    .select('booking_id, bookings!inner(rental_status)')
    .eq('driver_id', driverId)
    .eq('bookings.rental_status', 'picked_up')
    .limit(1);
  if (error) throw new Error('Could not check the driver\'s rentals');
  return (data ?? []).length > 0;
}

/**
 * The status a driver goes to when their details (the nationality and licence country included) or documents
 * change: an approval or
 * a pending review no longer matches what was checked, so it goes back to draft.
 * A driver asked for a correction keeps that status (and its reason) until resubmitted.
 */
export function statusAfterChange(status: Driver['status']): Driver['status'] {
  return status === 'approved' || status === 'submitted' ? 'draft' : status;
}

/** Where to email a driver's owner, in the language of their account. Null when there is no address. */
export async function ownerContact(ownerId: string | null): Promise<{ email: string; locale: Locale } | null> {
  if (!ownerId) return null;
  const db = createServiceClient();
  const [{ data: user, error }, { data: profile }] = await Promise.all([
    db.auth.admin.getUserById(ownerId),
    db.from('profiles').select('locale').eq('id', ownerId).maybeSingle(),
  ]);
  if (error) throw new Error('owner lookup failed');
  if (!user.user?.email) return null;
  return { email: user.user.email, locale: profile?.locale === 'en' ? 'en' : 'ms' };
}

/** Confirmed bookings that use the driver and have not been picked up yet, soonest first. */
export async function upcomingBookingsOfDriver(
  driverId: string,
): Promise<{ id: string; reference: string; starts_at: string; ends_at: string }[]> {
  const { data, error } = await createServiceClient()
    .from('booking_drivers')
    .select('bookings!inner(id, reference, starts_at, ends_at, status, rental_status)')
    .eq('driver_id', driverId)
    .eq('bookings.status', 'confirmed')
    .eq('bookings.rental_status', 'not_started');
  if (error) throw new Error('Could not load the driver\'s bookings');
  type Row = { id: string; reference: string; starts_at: string; ends_at: string };
  return (data ?? [])
    .map((row) => (Array.isArray(row.bookings) ? row.bookings[0] : row.bookings) as Row | null)
    .filter((b): b is Row => !!b)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
}
