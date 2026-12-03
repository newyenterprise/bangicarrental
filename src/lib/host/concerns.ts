import { expiredPapers, type PaperKind } from '../handover-rules';
import type { Booking, Host, HostStatus, ListingStatus, Vehicle } from '../types';

/** Why an upcoming booking needs the admin's attention. */
export type BookingConcern =
  | { kind: 'listing'; status: ListingStatus }
  | { kind: 'paper'; paper: PaperKind }
  | { kind: 'host'; status: HostStatus }
  | { kind: 'refused' };

/**
 * What is wrong with a booking that has not been picked up yet: the car is no longer listed (paused,
 * suspended, back in review), a paper has expired, or its host is not approved; or the host recorded
 * that the car could not be handed over (shown only until the car is picked up). Empty when all is well, or the booking is past that point.
 */
export function bookingConcerns(input: {
  booking: Pick<Booking, 'status' | 'rental_status' | 'handover_refused_at'>;
  vehicle: Pick<Vehicle, 'listing_status' | 'road_tax_expiry' | 'insurance_expiry'>;
  host: Pick<Host, 'status'>;
  /** Today as a Kuala Lumpur date key (YYYY-MM-DD). */
  todayKey: string;
}): BookingConcern[] {
  const { booking, vehicle, host, todayKey } = input;
  const concerns: BookingConcern[] = [];
  if (booking.status === 'confirmed' && booking.rental_status === 'not_started') {
    if (vehicle.listing_status !== 'listed') concerns.push({ kind: 'listing', status: vehicle.listing_status });
    for (const paper of expiredPapers(vehicle, todayKey)) concerns.push({ kind: 'paper', paper });
    if (host.status !== 'approved') concerns.push({ kind: 'host', status: host.status });
  }
  if (booking.handover_refused_at && booking.status !== 'cancelled' && booking.rental_status === 'not_started') concerns.push({ kind: 'refused' });
  return concerns;
}
