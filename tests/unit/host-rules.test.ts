import { describe, expect, it } from 'vitest';
import { carFormValues, carModelOptions } from '@/lib/host/car-form';
import { limitsComplete, limitsText, rateIssueMessage } from '@/lib/host/limits';
import {
  canDecideListing,
  canSubmitListing,
  canTogglePause,
  descriptionChanges,
  hasBlockers,
  flaggedHosts,
  hostCancellationFlag,
  hostCanEditListing,
  MAX_PICKUP_INSTRUCTIONS,
  isListingDecision,
  listingBlockers,
  listingChangedKey,
  listingMissing,
  needsReview,
  normalisePostcode,
  pickupInstructionsFor,
  postcodeAllowed,
  rateIssues,
  reportsUnreviewedChanges,
  statusAfterHostChange,
  vehicleAgeOk,
} from '@/lib/host/rules';
import type { ListingStatus, VehicleModel } from '@/lib/types';
import type { Vehicle } from '@/lib/types';

const emptyVehicle: Vehicle = {
  id: 'v1',
  model_id: 'm1',
  host_id: 'h1',
  label: '',
  registration_no: '',
  model_year: null,
  colour: '',
  notes: '',
  active: true,
  daily_rate_sen: 0,
  deposit_sen: 0,
  prep_buffer_minutes: 120,
  cancellation_preset: 'moderate',
  booking_mode: 'instant',
  description_ms: '',
  description_en: '',
  area: '',
  address: '',
  postcode: '',
  pickup_instructions_ms: '',
  pickup_instructions_en: '',
  listing_status: 'draft',
  review_note: null,
  road_tax_expiry: null,
  insurance_expiry: null,
  klia_enabled: false,
  klia_fee_sen: 0,
  delivery_enabled: false,
  delivery_base_fee_sen: 0,
  delivery_per_km_sen: 0,
  delivery_max_km: 0,
  home_lat: null,
  home_lng: null,
  created_at: '2030-12-20T02:00:00Z',
  updated_at: '2030-12-20T02:00:00Z',
};
const completeVehicle: Vehicle = {
  ...emptyVehicle,
  registration_no: 'WXY 1234',
  model_year: 2022,
  daily_rate_sen: 15000,
  deposit_sen: 30000,
  area: 'Bandar Baru Bangi',
  address: '1 Jalan Contoh, Bangi',
  postcode: '43650',
  road_tax_expiry: '2031-06-30',
  insurance_expiry: '2031-06-30',
};

describe('host rules', () => {
  it('keeps only the digits of a postcode', () => {
    expect(normalisePostcode(' 43-650 ')).toBe('43650');
  });

  it('accepts Bangi postcodes however they are typed', () => {
    expect(postcodeAllowed(' 43000 ', ['43000', '43650'])).toBe(true);
    expect(postcodeAllowed('43-650', ['43000', '43650'])).toBe(true);
    expect(postcodeAllowed('50000', ['43000', '43650'])).toBe(false);
    expect(postcodeAllowed('', ['43000'])).toBe(false);
  });

  it('accepts cars under 10 years old', () => {
    const today = new Date('2026-12-03T04:00:00Z');
    expect(vehicleAgeOk(2017, 10, today)).toBe(true);
    expect(vehicleAgeOk(2016, 10, today)).toBe(false);
    expect(vehicleAgeOk(null, 10, today)).toBe(false);
  });

  it('counts the age in the Kuala Lumpur year, which starts eight hours before UTC', () => {
    const newYearsEveUtc = new Date('2026-12-31T17:00:00Z'); // already 2027 in Kuala Lumpur
    expect(vehicleAgeOk(2017, 10, newYearsEveUtc)).toBe(false);
    expect(vehicleAgeOk(2018, 10, newYearsEveUtc)).toBe(true);
  });

  it('checks price against the car type limits, and treats null as no limit', () => {
    const limits = { min_daily_rate_sen: 8000, max_daily_rate_sen: 20000, max_deposit_sen: 50000 };
    expect(rateIssues({ daily_rate_sen: 7000, deposit_sen: 60000 }, limits)).toEqual(['rate_low', 'deposit_high']);
    expect(rateIssues({ daily_rate_sen: 25000, deposit_sen: 0 }, limits)).toEqual(['rate_high']);
    expect(rateIssues({ daily_rate_sen: 10000, deposit_sen: 50000 }, limits)).toEqual([]);
    expect(
      rateIssues({ daily_rate_sen: 1, deposit_sen: 999999 }, { min_daily_rate_sen: null, max_daily_rate_sen: null, max_deposit_sen: null }),
    ).toEqual([]);
  });

  it('lists what a car still needs before review', () => {
    expect(listingMissing(emptyVehicle, 0, new Set())).toEqual([
      'registration', 'year', 'rate', 'area', 'address', 'photos', 'grant', 'road_tax', 'insurance', 'road_tax_expiry', 'insurance_expiry',
    ]);
    expect(listingMissing(completeVehicle, 3, new Set(['grant', 'road_tax', 'insurance']))).toEqual([]);
    expect(listingMissing(completeVehicle, 2, new Set(['grant', 'road_tax', 'insurance']))).toEqual(['photos']);
    expect(listingMissing(completeVehicle, 3, new Set(['grant']))).toEqual(['road_tax', 'insurance']);
  });

  it('sends a listed car back to review only for identity and document changes', () => {
    expect(needsReview(completeVehicle, { daily_rate_sen: 9000 })).toBe(false);
    expect(needsReview(completeVehicle, { cancellation_preset: 'strict' })).toBe(false);
    expect(needsReview(completeVehicle, { booking_mode: 'request' })).toBe(false);
    expect(needsReview(completeVehicle, { registration_no: 'ABC 1' })).toBe(true);
    expect(needsReview(completeVehicle, { registration_no: completeVehicle.registration_no })).toBe(false);
    expect(needsReview(completeVehicle, { model_id: 'm2' })).toBe(true);
    expect(needsReview(completeVehicle, { model_year: 2021 })).toBe(true);
    expect(needsReview(completeVehicle, { road_tax_expiry: '2032-06-30' })).toBe(true);
    expect(needsReview(completeVehicle, { insurance_expiry: '2032-06-30' })).toBe(true);
  });
});

describe('listing decisions', () => {
  it.each([
    ['draft', 'listed', false],
    ['pending_review', 'listed', true],
    ['rejected', 'listed', true],
    ['suspended', 'listed', true],
    ['paused', 'listed', true],
    ['listed', 'listed', false],
    ['pending_review', 'rejected', true],
    ['draft', 'rejected', false],
    ['listed', 'rejected', false],
    ['rejected', 'rejected', false],
    ['suspended', 'rejected', false],
    ['paused', 'rejected', false],
    ['listed', 'suspended', true],
    ['paused', 'suspended', true],
    ['pending_review', 'suspended', true],
    ['draft', 'suspended', false],
    ['rejected', 'suspended', false],
    ['suspended', 'suspended', false],
  ] as [ListingStatus, string, boolean][])('from %s, %s is allowed: %s', (from, decision, allowed) => {
    expect(canDecideListing(from, decision)).toBe(allowed);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', '', 'draft', 'pending_review'])('does not treat "%s" as a decision', (value) => {
    expect(isListingDecision(value)).toBe(false);
    expect(canDecideListing('pending_review', value)).toBe(false);
  });
});

describe('host changes to a car', () => {
  it('sends only a draft or a rejected car for review', () => {
    expect(canSubmitListing('draft')).toBe(true);
    expect(canSubmitListing('rejected')).toBe(true);
    for (const status of ['pending_review', 'listed', 'paused', 'suspended'] as const) expect(canSubmitListing(status), status).toBe(false);
  });

  it('lets a host change a car in any status except suspended', () => {
    expect(hostCanEditListing('suspended')).toBe(false);
    for (const status of ['draft', 'pending_review', 'listed', 'paused', 'rejected'] as const) expect(hostCanEditListing(status), status).toBe(true);
  });

  it('switches only between listed and paused', () => {
    expect(canTogglePause('listed', 'paused')).toBe(true);
    expect(canTogglePause('paused', 'listed')).toBe(true);
    expect(canTogglePause('listed', 'listed')).toBe(false);
    expect(canTogglePause('paused', 'paused')).toBe(false);
    expect(canTogglePause('draft', 'listed')).toBe(false);
    expect(canTogglePause('suspended', 'listed')).toBe(false);
    expect(canTogglePause('rejected', 'paused')).toBe(false);
    expect(canTogglePause('listed', 'suspended')).toBe(false);
  });

  it('moves a listed or paused car back to review when something that needs review changed, and never changes another status', () => {
    expect(statusAfterHostChange('listed', true)).toBe('pending_review');
    expect(statusAfterHostChange('paused', true)).toBe('pending_review');
    expect(statusAfterHostChange('listed', false)).toBe('listed');
    expect(statusAfterHostChange('paused', false)).toBe('paused');
    for (const status of ['draft', 'pending_review', 'rejected', 'suspended'] as const) {
      expect(statusAfterHostChange(status, true), status).toBe(status);
      expect(statusAfterHostChange(status, false), status).toBe(status);
    }
  });
});

describe('pickup instructions shown to a renter', () => {
  const car = (ms: string, en: string) => ({ pickup_instructions_ms: ms, pickup_instructions_en: en });
  const settingsText = 'No. 1, Jalan Bisnes, Bangi';

  it("uses the car's own instructions, in the renter's language or else the other one", () => {
    expect(pickupInstructionsFor(car('Arahan', 'Directions'), false, 'en', settingsText)).toBe('Directions');
    expect(pickupInstructionsFor(car('Arahan', ''), false, 'en', settingsText)).toBe('Arahan');
    expect(pickupInstructionsFor(car('Arahan', 'Directions'), true, 'ms', settingsText)).toBe('Arahan');
  });

  it("falls back to the settings only for the business's own car", () => {
    expect(pickupInstructionsFor(car('', ' '), true, 'ms', settingsText)).toBe(settingsText);
    expect(pickupInstructionsFor(car('', ''), false, 'ms', settingsText)).toBe('');
    expect(pickupInstructionsFor(null, false, 'en', settingsText)).toBe('');
  });
});

describe('pickup instruction length', () => {
  it("allows a car's instructions to be as long as the settings' (the business's cars were given that text)", () => {
    expect(MAX_PICKUP_INSTRUCTIONS).toBe(4000);
  });
});

describe('what blocks a listing', () => {
  const today = new Date('2030-12-20T02:00:00Z');
  const limits = { min_daily_rate_sen: 8000, max_daily_rate_sen: 20000, max_deposit_sen: 50000 };
  const papers = new Set(['grant', 'road_tax', 'insurance']);

  it('is nothing for a complete car inside the limits', () => {
    expect(hasBlockers(listingBlockers(completeVehicle, limits, 3, papers, 10, today, true))).toBe(false);
  });

  it('reports what is missing, the price problems and an age that is too old', () => {
    const old = { ...completeVehicle, model_year: 2015, daily_rate_sen: 30000 };
    expect(listingBlockers(old, limits, 1, papers, 10, today, true)).toEqual({ missing: ['photos'], rate: ['rate_high'], tooOld: true, warnings: { missing: [], tooOld: false } });
  });

  it('holds a community car to the whole checklist', () => {
    const bare = { ...completeVehicle, model_year: null, area: '', address: '', road_tax_expiry: null, insurance_expiry: null };
    const blockers = listingBlockers(bare, limits, 0, new Set(), 10, today, true);
    expect(blockers.missing).toEqual(['year', 'area', 'address', 'photos', 'grant', 'road_tax', 'insurance', 'road_tax_expiry', 'insurance_expiry']);
    expect(hasBlockers(blockers)).toBe(true);
  });

  it('lets the business list a car with a registration number and a price, warning about the rest', () => {
    // The business's migrated car: no photos, papers, expiry dates, address or year, and an old one at that.
    const migrated = { ...completeVehicle, model_year: null, address: '', road_tax_expiry: null, insurance_expiry: null };
    const blockers = listingBlockers(migrated, limits, 0, new Set(), 10, today, false);
    expect(hasBlockers(blockers)).toBe(false);
    expect(blockers.warnings.missing).toEqual(['year', 'address', 'photos', 'grant', 'road_tax', 'insurance', 'road_tax_expiry', 'insurance_expiry']);
    const old = listingBlockers({ ...completeVehicle, model_year: 2001 }, limits, 3, papers, 10, today, false);
    expect(hasBlockers(old)).toBe(false);
    expect(old.warnings.tooOld).toBe(true);
  });

  it('still needs a registration number and a daily price for a business car', () => {
    const blockers = listingBlockers({ ...completeVehicle, registration_no: ' ', daily_rate_sen: 0 }, limits, 3, papers, 10, today, false);
    expect(blockers.missing).toEqual(['registration', 'rate']);
    expect(hasBlockers(blockers)).toBe(true);
  });

  it('holds only a community host to the price limits', () => {
    const expensive = { ...completeVehicle, daily_rate_sen: 90000 };
    expect(listingBlockers(expensive, limits, 3, papers, 10, today, false).rate).toEqual([]);
    expect(listingBlockers(expensive, limits, 3, papers, 10, today, true).rate).toEqual(['rate_high']);
  });

  it('reports a missing year as missing, not as too old', () => {
    const blockers = listingBlockers({ ...completeVehicle, model_year: null }, limits, 3, papers, 10, today, true);
    expect(blockers.missing).toEqual(['year']);
    expect(blockers.tooOld).toBe(false);
    expect(hasBlockers(blockers)).toBe(true);
  });
});

const model = (over: Partial<VehicleModel> = {}): VehicleModel => ({
  id: 'm1',
  slug: 'serena',
  name: 'Nissan Serena',
  seats: 7,
  transmission: 'automatic',
  tagline_ms: '',
  tagline_en: '',
  image_url: '',
  daily_rate_sen: 0,
  deposit_sen: 0,
  prep_buffer_minutes: 120,
  status: 'bookable',
  sort_order: 1,
  min_daily_rate_sen: 8000,
  max_daily_rate_sen: 20000,
  max_deposit_sen: 50000,
  ...over,
});
const en = (_ms: string, english: string) => english;

describe('car form helpers', () => {
  it('writes the price limits in one line', () => {
    expect(limitsText(model(), en)).toBe('RM80 – RM200 / 24 hours · Deposit up to RM500');
    expect(limitsText(model({ min_daily_rate_sen: null, max_daily_rate_sen: null, max_deposit_sen: null }), en)).toBe('Daily price: no limit · Deposit no limit');
    expect(limitsText(model({ min_daily_rate_sen: null }), en)).toContain('Up to RM200');
  });

  it('names the limit that was broken', () => {
    expect(rateIssueMessage('rate_high', model())[1]).toContain('RM200');
    expect(rateIssueMessage('rate_low', model())[0]).toContain('RM80');
    expect(rateIssueMessage('deposit_high', model())[1]).toContain('RM500');
  });

  it('shows a host no hidden car type, except the one the car is already on, and an admin all', () => {
    const models = [model({ id: 'a' }), model({ id: 'b', status: 'hidden', name: 'Hidden' }), model({ id: 'c', status: 'preview' })];
    expect(carModelOptions(models, en, { admin: false }).map((o) => o.id)).toEqual(['a', 'c']);
    expect(carModelOptions(models, en, { admin: false, currentModelId: 'b' }).map((o) => o.id)).toEqual(['a', 'b', 'c']);
    expect(carModelOptions(models, en, { admin: true }).map((o) => o.id)).toEqual(['a', 'b', 'c']);
    expect(carModelOptions(models, en, { admin: true })[0].label).toContain('RM80');
  });

  it('turns a car into form values, with prices in RM and blank for a price not set', () => {
    expect(carFormValues(null, 'm1')).toMatchObject({ model_id: 'm1', daily_rate: '', deposit: '', prep_buffer_minutes: '120', model_year: '' });
    expect(carFormValues({ ...completeVehicle, label: 'Serena 1', notes: 'Highway Star Hybrid' }, 'x')).toMatchObject({ label: 'Serena 1', notes: 'Highway Star Hybrid' });
    expect(carFormValues(completeVehicle, 'x')).toMatchObject({ model_id: 'm1', daily_rate: '150.00', deposit: '300.00', model_year: '2022', road_tax_expiry: '2031-06-30' });
  });
});

describe('limitsComplete', () => {
  const type = (status: VehicleModel['status'], min: number | null, max: number | null) => ({ status, min_daily_rate_sen: min, max_daily_rate_sen: max });
  it('needs a minimum and a maximum on every preview or bookable car type', () => {
    expect(limitsComplete([type('bookable', 10000, 30000), type('preview', 20000, 50000)])).toBe(true);
    expect(limitsComplete([type('bookable', 10000, null)])).toBe(false);
    expect(limitsComplete([type('preview', null, 50000)])).toBe(false);
    expect(limitsComplete([type('bookable', 10000, 30000), type('preview', null, null)])).toBe(false);
  });
  it('ignores hidden types and is not done with nothing to check', () => {
    expect(limitsComplete([type('bookable', 10000, 30000), type('hidden', null, null)])).toBe(true);
    expect(limitsComplete([type('hidden', null, null)])).toBe(false);
    expect(limitsComplete([])).toBe(false);
  });
});

describe('hostCancellationFlag', () => {
  const now = new Date('2026-12-10T04:00:00Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

  it('flags a host once the count of cancellations in the window is reached', () => {
    expect(hostCancellationFlag([daysAgo(1), daysAgo(30), daysAgo(89)], now, 3, 90)).toBe(true);
    expect(hostCancellationFlag([daysAgo(1), daysAgo(30), daysAgo(89), daysAgo(2)], now, 3, 90)).toBe(true);
  });

  it('does not flag fewer cancellations than the count', () => {
    expect(hostCancellationFlag([], now, 3, 90)).toBe(false);
    expect(hostCancellationFlag([daysAgo(1), daysAgo(2)], now, 3, 90)).toBe(false);
  });

  it('does not count a cancellation on day 91, nor one exactly the window old', () => {
    expect(hostCancellationFlag([daysAgo(1), daysAgo(30), daysAgo(91)], now, 3, 90)).toBe(false);
    expect(hostCancellationFlag([daysAgo(1), daysAgo(30), daysAgo(90)], now, 3, 90)).toBe(false);
    expect(hostCancellationFlag([daysAgo(1), daysAgo(30), new Date(daysAgo(90).getTime() + 1)], now, 3, 90)).toBe(true);
  });

  it('follows the count and the days it is given', () => {
    expect(hostCancellationFlag([daysAgo(1), daysAgo(5)], now, 2, 30)).toBe(true);
    expect(hostCancellationFlag([daysAgo(1), daysAgo(40)], now, 2, 30)).toBe(false);
    expect(hostCancellationFlag([daysAgo(1)], now, 1, 7)).toBe(true);
  });
});

describe('flaggedHosts', () => {
  const now = new Date('2026-12-10T04:00:00Z');
  const at = (host_id: string, days: number) => ({ host_id, cancelled_at: new Date(now.getTime() - days * 86_400_000).toISOString() });

  it('lists each host with enough cancellations in the window, the busiest first, counting only those inside it', () => {
    const rows = [at('a', 1), at('a', 2), at('a', 3), at('b', 1), at('b', 2), at('b', 91), at('c', 1), at('c', 2), at('c', 3), at('c', 4), at('c', 90)];
    expect(flaggedHosts(rows, now, 3, 90)).toEqual([{ hostId: 'c', count: 4 }, { hostId: 'a', count: 3 }]);
  });

  it('lists nobody when no host reaches the count', () => {
    expect(flaggedHosts([at('a', 1), at('b', 1)], now, 2, 90)).toEqual([]);
    expect(flaggedHosts([], now, 1, 90)).toEqual([]);
  });
});

describe('changes to an approved car that skip review', () => {
  it('are reported for a listed or paused car only', () => {
    const reported = (['draft', 'pending_review', 'listed', 'paused', 'rejected', 'suspended'] as ListingStatus[]).filter(reportsUnreviewedChanges);
    expect(reported).toEqual(['listed', 'paused']);
  });

  it('name the description that changed, ignoring spaces the form trims', () => {
    const before = { description_ms: 'Kereta bersih', description_en: 'Clean car' };
    expect(descriptionChanges(before, { description_ms: ' Kereta bersih ', description_en: 'Clean car' })).toEqual([]);
    expect(descriptionChanges(before, { description_ms: 'Kereta bersih', description_en: 'Very clean car' })).toEqual(['description_en']);
    expect(descriptionChanges(before, { description_ms: '', description_en: '' })).toEqual(['description_ms', 'description_en']);
  });

  it('are told to the admin once per car per hour', () => {
    expect(listingChangedKey('v1', new Date('2031-01-05T03:00:00Z'))).toBe(listingChangedKey('v1', new Date('2031-01-05T03:59:59Z')));
    expect(listingChangedKey('v1', new Date('2031-01-05T03:59:59Z'))).not.toBe(listingChangedKey('v1', new Date('2031-01-05T04:00:00Z')));
    expect(listingChangedKey('v1', new Date('2031-01-05T03:00:00Z'))).not.toBe(listingChangedKey('v2', new Date('2031-01-05T03:00:00Z')));
  });
});
