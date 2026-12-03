import 'server-only';
import { UUID } from '../renter/data';
import { createUserClient } from '../supabase/server';
import type { HostBooking, HostBookingDriver, Vehicle } from '../types';

// Everything here reads as the signed-in user, so row level security and the
// views decide what a host can see. Never swap in the service client.

/** The host's own cars (row level security limits the rows to their own). */
export async function listHostVehicles(): Promise<Vehicle[]> {
  const { data, error } = await (await createUserClient()).from('vehicles').select('*').order('created_at', { ascending: false });
  if (error) throw new Error('Could not load vehicles');
  return (data ?? []) as Vehicle[];
}

/** Bookings for the host's cars, soonest pickup first, from the host_bookings view. */
export async function listHostBookings(): Promise<HostBooking[]> {
  const { data, error } = await (await createUserClient()).from('host_bookings').select('*').order('starts_at', { ascending: true });
  if (error) throw new Error('Could not load bookings');
  return (data ?? []) as HostBooking[];
}

/**
 * One of the host's bookings with its drivers (name, verified, last four
 * licence characters only). Null when it is not theirs. The drivers view is
 * added with account-level drivers; until then the list is empty.
 */
export async function getHostBooking(id: string): Promise<{ booking: HostBooking; drivers: HostBookingDriver[] } | null> {
  if (!UUID.test(id)) return null;
  const supabase = await createUserClient();
  const { data: booking, error } = await supabase.from('host_bookings').select('*').eq('id', id).maybeSingle();
  if (error) throw new Error('Could not load booking');
  if (!booking) return null;
  // The error is ignored on purpose: the view does not exist until Task 7, which removes this ignore.
  const { data: drivers } = await supabase
    .from('host_booking_drivers')
    .select('*')
    .eq('booking_id', id)
    .order('is_primary', { ascending: false });
  return { booking: booking as HostBooking, drivers: (drivers ?? []) as HostBookingDriver[] };
}
