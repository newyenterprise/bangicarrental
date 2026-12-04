import type { Msg } from './admin/form';
import { klDateKey, rentalDays } from './time';
import type { Booking, Vehicle } from './types';

/**
 * The rules for moving a confirmed booking to other dates, which need no database. A renter may ask only for a period
 * of the same number of rental days; the car's host (or an admin) decides. The price does not change.
 */

/** A decline needs a reason of this many characters, which the renter reads in the outcome email. */
export const DATE_CHANGE_REASON_MIN = 10;
export const DATE_CHANGE_REASON_MAX = 500;

/** The number of rental days is the one the quote uses (a partial day rounds up). */
export function sameRentalDays(oldStart: Date, oldEnd: Date, newStart: Date, newEnd: Date): boolean {
  return rentalDays(oldStart, oldEnd) === rentalDays(newStart, newEnd);
}

export type DateChangeRefusal = 'not_open' | 'passed' | 'length' | 'lead_time' | 'docs_expire';

const HOUR_MS = 3_600_000;

/**
 * Why the booking cannot be moved to these dates, or null when it can. The booking must be confirmed and not picked
 * up; the new pickup must be ahead of now and not inside the lead time; the new period must have the same number of
 * rental days; and the car's road tax and insurance must run until the new return date (Kuala Lumpur), the rule of the
 * quote. A paper with no date recorded does not count as expired. The conflict check is the database's.
 */
export function dateChangeRefusal(input: {
  booking: Pick<Booking, 'status' | 'rental_status' | 'approval_status' | 'starts_at' | 'ends_at'>;
  vehicle: Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'>;
  start: Date;
  end: Date;
  now: Date;
  leadTimeHours: number;
}): DateChangeRefusal | null {
  const { booking, vehicle, start, end, now, leadTimeHours } = input;
  // A request that is not accepted and paid yet is not confirmed, so the status alone would do; the approval is checked too.
  const open = booking.status === 'confirmed' && booking.rental_status === 'not_started' && (booking.approval_status === 'not_required' || booking.approval_status === 'accepted');
  if (!open) return 'not_open';
  if (start.getTime() <= now.getTime()) return 'passed';
  if (!sameRentalDays(new Date(booking.starts_at), new Date(booking.ends_at), start, end)) return 'length';
  if (start.getTime() < now.getTime() + leadTimeHours * HOUR_MS) return 'lead_time';
  const returnDate = klDateKey(end);
  if ((vehicle.road_tax_expiry && returnDate > vehicle.road_tax_expiry) || (vehicle.insurance_expiry && returnDate > vehicle.insurance_expiry)) return 'docs_expire';
  return null;
}

/** What each refusal says, [Malay, English]; 'conflict' is the car being busy on the new dates. */
export const DATE_CHANGE_MESSAGE: Record<DateChangeRefusal | 'conflict', Msg> = {
  length: [
    'Tukar tarikh hanya untuk bilangan hari yang sama. Untuk tempoh lain, batalkan dan tempah semula.',
    'Dates can only be changed to the same number of days. For a different length, cancel and book again.',
  ],
  not_open: [
    'Tempahan ini sudah dibatalkan, diambil atau belum disahkan, jadi tarikhnya tidak boleh ditukar lagi.',
    'This booking is cancelled, picked up or not confirmed, so its dates can no longer be changed.',
  ],
  passed: [
    'Tarikh yang diminta sudah berlalu, jadi permintaan ini tidak boleh diluluskan lagi. Tolak permintaan ini.',
    'The requested dates have passed, so this request can no longer be approved. Decline it.',
  ],
  lead_time: [
    'Waktu ambil yang diminta terlalu hampir dengan sekarang (kurang daripada masa notis minimum). Tolak permintaan ini.',
    'The requested pickup is too close to now (inside the minimum notice). Decline this request.',
  ],
  docs_expire: [
    'Cukai jalan atau insurans kereta tamat sebelum tarikh pulang yang diminta. Kemas kini tarikhnya, atau tolak permintaan ini.',
    'The car’s road tax or insurance expires before the requested return date. Update the dates, or decline this request.',
  ],
  conflict: [
    'Kereta tidak kosong pada tarikh yang diminta. Tolak permintaan ini.',
    'The car is not free on the requested dates. Decline this request.',
  ],
};
