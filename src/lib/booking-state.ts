import { isCountryCode, permitRequired } from './countries';
import { klDateKey } from './time';
import type { Agreement, Booking, DocumentRow, DocumentSlot, Driver } from './types';

/** Every driver uploads these; a licence from outside ASEAN also needs the permit (see missingDocuments). */
export const REQUIRED_DOCUMENTS: DocumentSlot[] = ['identity', 'licence'];

export type NextAction =
  | 'payment_attention'
  | 'request_waiting'
  | 'request_accepted'
  | 'request_processing'
  | 'request_declined'
  | 'request_lapsed'
  | 'request_unpaid'
  | 'unpaid'
  | 'cancelled'
  | 'details'
  | 'upload'
  | 'correct'
  | 'review'
  | 'licence'
  | 'agreement_pending'
  | 'sign'
  | 'ready'
  | 'active'
  | 'completed';

export type BookingState = {
  next: NextAction;
  /** The driver the next action is about, when there is one. */
  driverId: string | null;
  driversComplete: boolean;
  /** Every linked driver is approved and their licence is valid on the return date. */
  allApproved: boolean;
  agreementSigned: boolean;
  /** Payment confirmed + every driver approved + current agreement signed. */
  readyForPickup: boolean;
};

/** The account holder's own driver also gives an address; other drivers do not need one. */
export function driverDetailsComplete(driver: Driver): boolean {
  const base =
    driver.full_name.trim() !== '' &&
    driver.id_number.trim() !== '' &&
    driver.licence_number.trim() !== '' &&
    !!driver.licence_expiry &&
    !!driver.date_of_birth &&
    driver.phone.trim() !== '';
  return driver.is_self ? base && driver.address.trim() !== '' : base;
}

/**
 * Both countries are given. Every new or edited driver gives them; an approved driver from before they were asked
 * keeps their approval until their next edit, so this is asked only of drivers not approved yet.
 */
export function driverCountriesComplete(driver: Pick<Driver, 'nationality' | 'licence_country'>): boolean {
  return isCountryCode(driver.nationality) && isCountryCode(driver.licence_country);
}

/**
 * The licence is still valid on the day the car is returned (Kuala Lumpur date),
 * the same rule as booking_drivers_ready() in the database.
 */
export function licenceCovers(driver: Pick<Driver, 'licence_expiry'>, endsAt: string): boolean {
  return !!driver.licence_expiry && driver.licence_expiry >= klDateKey(endsAt);
}

/** At least one driver, each approved and licensed until the return. */
export function driversReady(booking: Pick<Booking, 'ends_at'>, drivers: Driver[]): boolean {
  return drivers.length > 0 && drivers.every((d) => d.status === 'approved' && licenceCovers(d, booking.ends_at));
}

/** Which slot a document fills: the permit is a licence document of variant 'permit'. */
export function documentSlot(document: Pick<DocumentRow, 'kind' | 'variant'>): DocumentSlot {
  return document.variant === 'permit' ? 'permit' : document.kind;
}

/**
 * The documents the driver still has to upload: the identity document and the licence, and the international driving
 * permit when the licence country needs one and the admin has not waived it.
 */
export function missingDocuments(
  driver: Pick<Driver, 'id' | 'licence_country' | 'permit_waived_at'>,
  documents: DocumentRow[],
): DocumentSlot[] {
  const present = new Set(documents.filter((d) => d.driver_id === driver.id && d.status === 'active').map(documentSlot));
  const required = permitRequired(driver.licence_country ?? null) && !driver.permit_waived_at ? [...REQUIRED_DOCUMENTS, 'permit' as const] : REQUIRED_DOCUMENTS;
  return required.filter((slot) => !present.has(slot));
}

/**
 * Where a request-first booking stands, until it is confirmed or cancelled (then it reads as any booking). Null for an
 * instant booking. A request whose answer or payment time has passed reads as ended even before the scheduled task has
 * marked it, so no page offers an answer or a payment that can no longer be made.
 * - waiting: the host has not answered and still can;
 * - accepted: the host accepted and the renter can still pay;
 * - processing: the host accepted and the renter's delayed payment waits for the bank (the dates stay held);
 * - declined: the host declined;
 * - lapsed: the host did not answer in time;
 * - unpaid: the host accepted but the renter did not pay in time.
 */
export type RequestState = 'waiting' | 'accepted' | 'processing' | 'declined' | 'lapsed' | 'unpaid';

export function requestState(
  booking: Pick<Booking, 'status' | 'approval_status' | 'payment_status' | 'host_respond_by' | 'pay_by'>,
  now: Date = new Date(),
): RequestState | null {
  if (booking.approval_status === 'not_required' || booking.status === 'confirmed' || booking.status === 'cancelled') return null;
  const open = booking.status === 'pending_payment';
  const before = (at: string | null) => !!at && new Date(at).getTime() > now.getTime();
  switch (booking.approval_status) {
    case 'pending':
      return open && before(booking.host_respond_by) ? 'waiting' : 'lapsed';
    case 'accepted':
      if (open && booking.payment_status === 'processing') return 'processing';
      return open && before(booking.pay_by) ? 'accepted' : 'unpaid';
    case 'declined':
      return 'declined';
    case 'lapsed':
      return 'lapsed';
    default:
      return null;
  }
}

/**
 * Whether the admin may release a booking's hold by hand ("Release hold"): a booking still pending payment that is not
 * a live request. A request is live while the host may still answer it (pending, before host_respond_by) or the renter
 * may still pay it (accepted, before pay_by, a payment on its way included): it ends by its own rules. Anything else
 * pending payment whose hold's own time (hold_expires_at) has run out is stuck (a payment that needs attention, a
 * payment stuck processing, a checkout that cannot be closed) and would otherwise keep the car's dates for ever.
 */
export function holdReleasable(
  booking: Pick<Booking, 'status' | 'approval_status' | 'host_respond_by' | 'pay_by' | 'hold_expires_at'>,
  now: Date = new Date(),
): boolean {
  if (booking.status !== 'pending_payment') return false;
  const before = (at: string | null) => !!at && new Date(at).getTime() > now.getTime();
  // The hold's own time must have run out: a fresh instant checkout is one the renter may be paying right now.
  if (before(booking.hold_expires_at)) return false;
  if (booking.approval_status === 'pending' && before(booking.host_respond_by)) return false;
  if (booking.approval_status === 'accepted' && before(booking.pay_by)) return false;
  return true;
}

/** The key a booking's status is labelled by: its request's state while it is a request, else its status. */
export function bookingStatusKey(
  booking: Pick<Booking, 'status' | 'approval_status' | 'payment_status' | 'host_respond_by' | 'pay_by'>,
  now: Date = new Date(),
): string {
  const request = requestState(booking, now);
  return request ? `request_${request}` : booking.status;
}

/** Hours and minutes from now until `until` (0 when it has passed), for "time left" lines. */
export function timeLeft(until: string | Date, now: Date = new Date()): { hours: number; minutes: number } {
  const minutes = Math.max(0, Math.floor((new Date(until).getTime() - now.getTime()) / 60_000));
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

export function isPaid(booking: Pick<Booking, 'payment_status'>): boolean {
  return booking.payment_status === 'paid' || booking.payment_status === 'partially_refunded';
}

/**
 * Works out the single next thing a renter should do. Payment, verification,
 * signature, rental and deposit are separate statuses; this only reads them.
 */
export function computeBookingState(input: {
  booking: Booking;
  /** The drivers linked to the booking. */
  drivers: Driver[];
  documents: DocumentRow[];
  /** The current (pending or signed) agreement, if any. */
  agreement: Pick<Agreement, 'status'> | null;
  now?: Date;
}): BookingState {
  const { booking, drivers, documents, agreement, now = new Date() } = input;
  const allApproved = driversReady(booking, drivers);
  const driversComplete =
    drivers.length > 0 && drivers.every((d) => driverDetailsComplete(d) && missingDocuments(d, documents).length === 0);
  const agreementSigned = agreement?.status === 'signed';
  const readyForPickup = booking.status === 'confirmed' && isPaid(booking) && allApproved && agreementSigned;
  const base = { driversComplete, allApproved, agreementSigned, readyForPickup, driverId: null as string | null };

  if (booking.payment_status === 'needs_attention') return { ...base, next: 'payment_attention' };
  if (booking.status === 'cancelled') return { ...base, next: 'cancelled' };
  const request = requestState(booking, now);
  if (request) return { ...base, next: `request_${request}` };
  if (booking.status !== 'confirmed') return { ...base, next: 'unpaid' };
  if (booking.rental_status === 'returned') return { ...base, next: 'completed' };
  if (booking.rental_status === 'picked_up') return { ...base, next: 'active' };

  const correction = drivers.find((d) => d.status === 'correction_requested');
  if (correction) return { ...base, next: 'correct', driverId: correction.id };

  const drafts = drivers.filter((d) => d.status === 'draft');
  const needsDetails = drafts.find((d) => !driverDetailsComplete(d) || !driverCountriesComplete(d));
  if (needsDetails) return { ...base, next: 'details', driverId: needsDetails.id };
  // details are complete but documents are missing or the driver was never submitted
  if (drafts[0]) return { ...base, next: 'upload', driverId: drafts[0].id };

  // An approved driver whose licence runs out before the return: renew it or choose another driver.
  const shortLicence = drivers.find((d) => d.status === 'approved' && !licenceCovers(d, booking.ends_at));
  if (shortLicence) return { ...base, next: 'licence', driverId: shortLicence.id };

  if (!allApproved) return { ...base, next: 'review' };
  if (!agreement) return { ...base, next: 'agreement_pending' };
  if (!agreementSigned) return { ...base, next: 'sign' };
  return { ...base, next: 'ready' };
}
