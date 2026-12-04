import { klDateKey } from '../time';
import type { ListingStatus, Vehicle, VehicleModel } from '../types';

export const MIN_LISTING_PHOTOS = 3;
export const MAX_LISTING_PHOTOS = 10;
/** The listing-photos bucket refuses anything larger. */
export const MAX_LISTING_PHOTO_BYTES = 5 * 1024 * 1024;
/** The longest pickup instructions, on a car and in the settings (the business's cars were given the settings' text). */
export const MAX_PICKUP_INSTRUCTIONS = 4000;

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

/**
 * What a host can change on an approved car without a new review: its photos and its two descriptions. They go
 * live at once, so the admin is told and looks afterwards.
 */
export type UnreviewedChange = 'photos' | 'description_ms' | 'description_en';

/**
 * Whether the admin is told about a host's unreviewed change to a car in this status: a listed car, and a paused one,
 * which was approved and can be resumed without a review. A car in draft or review is looked at anyway.
 */
export const reportsUnreviewedChanges = (status: ListingStatus): boolean => status === 'listed' || status === 'paused';

/** Which description a save changed, compared as the form trims them. */
export function descriptionChanges(
  before: Pick<Vehicle, 'description_ms' | 'description_en'>,
  after: Pick<Vehicle, 'description_ms' | 'description_en'>,
): UnreviewedChange[] {
  return (['description_ms', 'description_en'] as const).filter((field) => (before[field] ?? '').trim() !== (after[field] ?? '').trim());
}

/** The admin is told once per car per hour (the UTC clock hour): later changes in that hour are in the audit log. */
export const listingChangedKey = (vehicleId: string, at: Date): string => `listing_changed:${vehicleId}:${at.toISOString().slice(0, 13)}`;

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

/** What stops a car from being listed, and (`warnings`) what is worth adding but does not stop it. */
export type ListingBlockers = {
  missing: ListingGap[];
  rate: RateIssue[];
  tooOld: boolean;
  warnings: { missing: ListingGap[]; tooOld: boolean };
};

/** All a business car needs to be listed: the rest of the checklist is shown to the admin as a warning. */
const BUSINESS_REQUIRED: readonly ListingGap[] = ['registration', 'rate'];

/**
 * Everything that stops a car from being listed. A community host's car (`community`) needs the whole checklist,
 * a model year under the age limit and prices inside the car type's limits. A car of the business host needs only
 * a registration number and a daily price above zero: its other gaps and its age are warnings, and the business
 * sets its own prices. A missing model year is reported as missing, not as too old.
 */
export function listingBlockers(
  v: Vehicle,
  limits: Pick<VehicleModel, 'min_daily_rate_sen' | 'max_daily_rate_sen' | 'max_deposit_sen'>,
  photos: number,
  docs: Set<string>,
  maxAgeYears: number,
  today: Date,
  community: boolean,
): ListingBlockers {
  const missing = listingMissing(v, photos, docs);
  const tooOld = v.model_year !== null && !vehicleAgeOk(v.model_year, maxAgeYears, today);
  if (community) return { missing, rate: rateIssues(v, limits), tooOld, warnings: { missing: [], tooOld: false } };
  return {
    missing: missing.filter((gap) => BUSINESS_REQUIRED.includes(gap)),
    rate: [],
    tooOld: false,
    warnings: { missing: missing.filter((gap) => !BUSINESS_REQUIRED.includes(gap)), tooOld },
  };
}

export const hasBlockers = (b: ListingBlockers): boolean => b.missing.length > 0 || b.rate.length > 0 || b.tooOld;

/** The business host's names, taken from the business settings. */
export function businessHostNames(settings: { company_name: string; display_name: string }): { legal_name: string; display_name: string } {
  return { legal_name: settings.company_name.trim() || settings.display_name.trim(), display_name: settings.display_name.trim() };
}

/**
 * The pickup instructions a renter sees: the car's own, in their language or else the other one. Only a car of
 * the business host falls back to the business's default instructions from the settings; a community car with
 * none of its own shows none.
 */
export function pickupInstructionsFor(
  car: Pick<Vehicle, 'pickup_instructions_ms' | 'pickup_instructions_en'> | null,
  isBusinessCar: boolean,
  locale: 'ms' | 'en',
  businessDefault: string,
): string {
  const own = (car?.[`pickup_instructions_${locale}`] || car?.[`pickup_instructions_${locale === 'ms' ? 'en' : 'ms'}`] || '').trim();
  return own || (isBusinessCar ? businessDefault.trim() : '');
}

/**
 * Where the window of host cancellations begins: `days` before `now`. A cancellation counts only when it is
 * later than this (one exactly `days` days old is outside).
 */
export const hostCancellationWindowStart = (now: Date, days: number): Date => new Date(now.getTime() - days * 86_400_000);

/** Whether a host has cancelled `count` or more bookings within the last `days` days: then the admin is told. */
export function hostCancellationFlag(cancelledAt: Date[], now: Date, count: number, days: number): boolean {
  const from = hostCancellationWindowStart(now, days).getTime();
  return cancelledAt.filter((at) => at.getTime() > from).length >= count;
}

/**
 * The hosts flagged by their cancellations (hostCancellationFlag), each with how many cancellations count, most
 * first. Rows older than the window are ignored.
 */
export function flaggedHosts(rows: { host_id: string; cancelled_at: string }[], now: Date, count: number, days: number): { hostId: string; count: number }[] {
  const from = hostCancellationWindowStart(now, days).getTime();
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (new Date(row.cancelled_at).getTime() > from) counts.set(row.host_id, (counts.get(row.host_id) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, n]) => n >= count)
    .map(([hostId, n]) => ({ hostId, count: n }))
    .sort((a, b) => b.count - a.count);
}

/** The reason a host gives for cancelling a booking, in characters after trimming. The admin and the renter read it. */
export const HOST_CANCEL_REASON_MIN = 10;
export const HOST_CANCEL_REASON_MAX = 500;
