import { klDateKey } from '../time';
import type { Vehicle, VehicleModel } from '../types';

export const MIN_LISTING_PHOTOS = 3;

export type RateIssue = 'rate_low' | 'rate_high' | 'deposit_high';
export type ListingGap =
  | 'registration'
  | 'year'
  | 'rate'
  | 'area'
  | 'address'
  | 'photos'
  | 'grant'
  | 'road_tax'
  | 'insurance'
  | 'road_tax_expiry'
  | 'insurance_expiry';

/** Digits only, so "43-650" and " 43650 " compare equal. */
export function normalisePostcode(input: string): string {
  return input.replace(/\D/g, '');
}

export function postcodeAllowed(input: string, allowed: string[]): boolean {
  const postcode = normalisePostcode(input);
  return postcode !== '' && allowed.some((a) => normalisePostcode(a) === postcode);
}

/** The car's age is the current Kuala Lumpur year minus its model year, and must be under the maximum. */
export function vehicleAgeOk(modelYear: number | null, maxAgeYears: number, today: Date): boolean {
  if (modelYear === null) return false;
  const currentYear = Number(klDateKey(today).slice(0, 4));
  return currentYear - modelYear < maxAgeYears;
}

/** Compares a host's prices with the limits of the car type. A null limit means no limit. */
export function rateIssues(
  v: { daily_rate_sen: number; deposit_sen: number },
  limits: Pick<VehicleModel, 'min_daily_rate_sen' | 'max_daily_rate_sen' | 'max_deposit_sen'>,
): RateIssue[] {
  const issues: RateIssue[] = [];
  if (limits.min_daily_rate_sen !== null && v.daily_rate_sen < limits.min_daily_rate_sen) issues.push('rate_low');
  if (limits.max_daily_rate_sen !== null && v.daily_rate_sen > limits.max_daily_rate_sen) issues.push('rate_high');
  if (limits.max_deposit_sen !== null && v.deposit_sen > limits.max_deposit_sen) issues.push('deposit_high');
  return issues;
}

/** What a car still needs before it can be sent for review. `docs` holds the active car document kinds. */
export function listingMissing(v: Vehicle, photos: number, docs: Set<string>): ListingGap[] {
  const missing: ListingGap[] = [];
  if (!v.registration_no.trim()) missing.push('registration');
  if (v.model_year === null) missing.push('year');
  if (v.daily_rate_sen <= 0) missing.push('rate');
  if (!v.area.trim()) missing.push('area');
  if (!v.address.trim()) missing.push('address');
  if (photos < MIN_LISTING_PHOTOS) missing.push('photos');
  if (!docs.has('grant')) missing.push('grant');
  if (!docs.has('road_tax')) missing.push('road_tax');
  if (!docs.has('insurance')) missing.push('insurance');
  if (!v.road_tax_expiry) missing.push('road_tax_expiry');
  if (!v.insurance_expiry) missing.push('insurance_expiry');
  return missing;
}

const REVIEWED_FIELDS = ['registration_no', 'model_id', 'model_year', 'road_tax_expiry', 'insurance_expiry'] as const;

/** A change to what the car is, or to its papers, needs the admin to look again. Price and wording do not. */
export function needsReview(before: Vehicle, after: Partial<Vehicle>): boolean {
  return REVIEWED_FIELDS.some((field) => field in after && after[field] !== before[field]);
}
