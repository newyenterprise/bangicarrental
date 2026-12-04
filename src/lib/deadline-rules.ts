import type { BookingState } from './booking-state';
import type { Booking, Driver } from './types';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** A booking paid late, or moved late, still gets this long, from the payment or the move, to finish verification. */
const MIN_HOURS_AFTER_PAYMENT = 3;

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

/**
 * When the renter must have finished verification (drivers approved, agreement signed): the setting's hours before
 * pickup, but never sooner than 3 hours after the payment, so a booking paid late is not cancelled before the renter
 * had a fair chance. A booking whose dates were moved after that (`movedAt`, the latest move) gets the same grace
 * from the move: a move can ask the renter to sign a new agreement, and the new pickup may be closer than the
 * setting's hours, so without it the deadline could be past the moment the host approves.
 */
export function verificationDeadline(startsAt: Date, paidAt: Date, deadlineHours: number, movedAt?: Date | null): Date {
  const since = movedAt && movedAt.getTime() > paidAt.getTime() ? movedAt : paidAt;
  return new Date(Math.max(startsAt.getTime() - deadlineHours * HOUR_MS, since.getTime() + MIN_HOURS_AFTER_PAYMENT * HOUR_MS));
}

/**
 * Whether the verification deadline is the renter's to meet: they owe driver details, a correction or a signature, and
 * the booking has no payment problem. A payment that needs attention is the admin's to sort out first, so the renter
 * is neither cancelled nor reminded for it, and the page does not show them a deadline.
 */
export function deadlineAppliesToRenter(state: Pick<BookingState, 'next'>, drivers: Pick<Driver, 'status'>[]): boolean {
  return state.next !== 'payment_attention' && renterOwes(state, drivers);
}

/**
 * True when the next step is the renter's: a driver is still a draft or was sent back for a correction, or the
 * agreement waits for their signature. When it is the admin's turn (a review, a missing agreement, a payment to
 * check) the renter owes nothing and is not cancelled for the wait.
 */
export function renterOwes(state: Pick<BookingState, 'next'>, drivers: Pick<Driver, 'status'>[]): boolean {
  return state.next === 'sign' || drivers.some((d) => d.status === 'draft' || d.status === 'correction_requested');
}
