import type { Booking } from './types';

const MINUTE_MS = 60_000;

/** The moment a renter who has not come for the car may be marked a no-show: the pickup time plus the wait. */
export function noShowFrom(startsAt: Date, waitMinutes: number): Date {
  return new Date(startsAt.getTime() + waitMinutes * MINUTE_MS);
}

/**
 * True when a renter may be marked a no-show now: the booking is still confirmed, the car has not been picked up,
 * and the wait after the pickup time (the `no_show_wait_minutes` setting) has passed. The wait is met exactly at its end.
 */
export function canMarkNoShow(booking: Pick<Booking, 'status' | 'rental_status'> & { starts_at: Date | string }, now: Date, waitMinutes: number): boolean {
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') return false;
  const startsAt = new Date(booking.starts_at);
  if (Number.isNaN(startsAt.getTime())) return false;
  return now.getTime() >= noShowFrom(startsAt, waitMinutes).getTime();
}
