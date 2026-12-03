import { describe, expect, it } from 'vitest';
import { listingMissing, needsReview, normalisePostcode, postcodeAllowed, rateIssues, vehicleAgeOk } from '@/lib/host/rules';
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
    expect(needsReview(completeVehicle, { registration_no: 'ABC 1' })).toBe(true);
    expect(needsReview(completeVehicle, { registration_no: completeVehicle.registration_no })).toBe(false);
    expect(needsReview(completeVehicle, { model_id: 'm2' })).toBe(true);
    expect(needsReview(completeVehicle, { model_year: 2021 })).toBe(true);
    expect(needsReview(completeVehicle, { road_tax_expiry: '2032-06-30' })).toBe(true);
    expect(needsReview(completeVehicle, { insurance_expiry: '2032-06-30' })).toBe(true);
  });
});
