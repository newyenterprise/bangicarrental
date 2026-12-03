import { klDateKey } from '../time';
import type { ListingStatus, Vehicle, VehicleModel } from '../types';

export const MIN_LISTING_PHOTOS = 3;
export const MAX_LISTING_PHOTOS = 10;
/** The listing-photos bucket refuses anything larger. */
export const MAX_LISTING_PHOTO_BYTES = 5 * 1024 * 1024;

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

export type ListingDecision = 'listed' | 'rejected' | 'suspended';

/** The statuses an admin can give each decision from. */
const LISTING_DECIDABLE_FROM: Record<ListingDecision, readonly ListingStatus[]> = {
  listed: ['pending_review', 'rejected', 'suspended', 'paused'],
  rejected: ['pending_review'],
  suspended: ['listed', 'paused', 'pending_review'],
};

/** Own keys only, so a value like "constructor" from a forged form is not a decision. */
export const isListingDecision = (value: string): value is ListingDecision => Object.hasOwn(LISTING_DECIDABLE_FROM, value);

/** Whether a car in status `from` may be given this decision. False for anything that is not a decision. */
export function canDecideListing(from: ListingStatus, decision: string): boolean {
  return isListingDecision(decision) && LISTING_DECIDABLE_FROM[decision].includes(from);
}

/** A host sends a new or rejected car for review. A paused car was approved already and is resumed instead. */
export const canSubmitListing = (status: ListingStatus): boolean => status === 'draft' || status === 'rejected';

/** A host can change a car in any status except suspended. */
export const hostCanEditListing = (status: ListingStatus): boolean => status !== 'suspended';

/** A host switches a car only between listed and paused. */
export const canTogglePause = (from: ListingStatus, to: string): boolean =>
  (from === 'listed' && to === 'paused') || (from === 'paused' && to === 'listed');

/**
 * The status after a host saves or changes the papers of a car. Nothing changes by itself except a listed or
 * paused car (both were approved, and a paused one can be resumed without another look), which goes back to review
 * when what the car is (or its papers) changed. A rejected car stays rejected until sent again.
 */
export function statusAfterHostChange(status: ListingStatus, reviewNeeded: boolean): ListingStatus {
  return (status === 'listed' || status === 'paused') && reviewNeeded ? 'pending_review' : status;
}

export type ListingBlockers = { missing: ListingGap[]; rate: RateIssue[]; tooOld: boolean };

/**
 * Everything that stops a car from being listed. Prices are only held to the car type's limits for a community
 * host's car (`checkRates`); the business sets its own. A missing model year is reported as missing, not as too old.
 */
export function listingBlockers(
  v: Vehicle,
  limits: Pick<VehicleModel, 'min_daily_rate_sen' | 'max_daily_rate_sen' | 'max_deposit_sen'>,
  photos: number,
  docs: Set<string>,
  maxAgeYears: number,
  today: Date,
  checkRates: boolean,
): ListingBlockers {
  return {
    missing: listingMissing(v, photos, docs),
    rate: checkRates ? rateIssues(v, limits) : [],
    tooOld: v.model_year !== null && !vehicleAgeOk(v.model_year, maxAgeYears, today),
  };
}

export const hasBlockers = (b: ListingBlockers): boolean => b.missing.length > 0 || b.rate.length > 0 || b.tooOld;
