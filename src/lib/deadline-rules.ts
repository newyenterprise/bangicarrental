import type { BookingState } from './booking-state';
import type { Agreement, Booking, Driver } from './types';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** A booking paid late, moved late, or whose step became the renter's late still gets this long from then to finish verification. */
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
 * pickup, but never sooner than 3 hours after the latest of the payment, the last move of the dates (`movedAt`) and
 * the moment the step the renter owes now became theirs (`turnSince`, see renterTurnSince). So a booking paid late,
 * moved late, or handed back to the renter late (the admin approved late and the agreement was made, the admin asked
 * for a correction, the renter changed a document or the driver list) is not cancelled before the renter had a fair
 * chance: without it the deadline could already be past the moment the step became theirs.
 */
export function verificationDeadline(startsAt: Date, paidAt: Date, deadlineHours: number, movedAt?: Date | null, turnSince?: Date | null): Date {
  const since = Math.max(paidAt.getTime(), movedAt?.getTime() ?? -Infinity, turnSince?.getTime() ?? -Infinity);
  return new Date(Math.max(startsAt.getTime() - deadlineHours * HOUR_MS, since + MIN_HOURS_AFTER_PAYMENT * HOUR_MS));
}

/** A driver as renterTurnSince reads it; `linked_at` is when the driver was put on this booking, when known. */
export type TurnDriver = Pick<Driver, 'status' | 'reviewed_at' | 'updated_at'> & { linked_at?: string | null };

/**
 * When the step the renter owes now became theirs: the latest of the current agreement's creation, when it waits for
 * their signature, and, for each driver they owe on, the moment it last became theirs: for a driver sent back for a
 * correction, the review that asked for it; for a draft, its last change (a new document or an edit puts an approved
 * driver back to draft); and for either, the moment it was put on this booking, when that came later. Null when the
 * renter owes nothing. Times that cannot be read are left out.
 */
export function renterTurnSince(state: Pick<BookingState, 'next'>, drivers: TurnDriver[], agreement: Pick<Agreement, 'status' | 'created_at'> | null): Date | null {
  const times: (string | null | undefined)[] = [];
  if (state.next === 'sign' && agreement?.status === 'pending_signature') times.push(agreement.created_at);
  for (const d of drivers) {
    if (d.status === 'correction_requested') times.push(d.reviewed_at ?? d.updated_at, d.linked_at);
    else if (d.status === 'draft') times.push(d.updated_at, d.linked_at);
  }
  const latest = Math.max(...times.map((t) => (t ? new Date(t).getTime() : NaN)).filter((t) => !Number.isNaN(t)));
  return Number.isFinite(latest) ? new Date(latest) : null;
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
