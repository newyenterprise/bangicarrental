import { describe, expect, it } from 'vitest';
import {
  HOST_TRIP,
  PLACE_KINDS,
  effectiveOptions,
  flightArrivalIssue,
  legFeeSen,
  normaliseFlightNumber,
  placeLabel,
  tripIssue,
  type PlaceOptions,
  type Trip,
} from '@/lib/trip-rules';

const options: PlaceOptions = { kliaEnabled: true, kliaFeeSen: 5000, deliveryEnabled: true, baseFeeSen: 1000, perKmSen: 150, maxKm: 50 };
const startsAt = new Date('2031-01-10T02:00:00Z');
const minute = 60_000;
const hour = 60 * minute;
const address = (distance_m: number) => ({ place: 'address' as const, address: '1 Jalan Ujian, Bangi', place_id: 'pl_1', distance_m });
const kliaPickup = (extra: Partial<Trip> = {}): Trip => ({
  pickup: { place: 'klia_t1' },
  return: { place: 'host' },
  flight_number: 'MH123',
  flight_arrives_at: new Date(startsAt.getTime() - hour).toISOString(),
  ...extra,
});

describe('legFeeSen', () => {
  it('charges nothing at the host and the KLIA fee at either terminal', () => {
    expect(legFeeSen({ place: 'host' }, options)).toBe(0);
    expect(legFeeSen({ place: 'klia_t1' }, options)).toBe(5000);
    expect(legFeeSen({ place: 'klia_t2' }, options)).toBe(5000);
  });

  it('charges the base fee plus the fee per started km for an address', () => {
    expect(legFeeSen(address(12_001), options)).toBe(1000 + 13 * 150);
    expect(legFeeSen(address(12_000), options)).toBe(1000 + 12 * 150);
    expect(legFeeSen(address(0), options)).toBe(1000);
  });
});

describe('tripIssue', () => {
  it('accepts the host trip on any car', () => {
    expect(tripIssue(HOST_TRIP, { ...options, kliaEnabled: false, deliveryEnabled: false }, startsAt)).toBeNull();
    expect(PLACE_KINDS).toEqual(['host', 'klia_t1', 'klia_t2', 'address']);
  });

  it('lets an address exactly at the maximum through and refuses a metre more', () => {
    expect(tripIssue({ pickup: address(50_000), return: { place: 'host' } }, options, startsAt)).toBeNull();
    expect(tripIssue({ pickup: address(50_001), return: { place: 'host' } }, options, startsAt)).toBe('TOO_FAR');
    expect(tripIssue({ pickup: { place: 'host' }, return: address(50_001) }, options, startsAt)).toBe('TOO_FAR');
  });

  it('refuses KLIA and delivery on a car that does not offer them', () => {
    expect(tripIssue(kliaPickup(), { ...options, kliaEnabled: false }, startsAt)).toBe('KLIA_UNAVAILABLE');
    expect(tripIssue({ pickup: { place: 'host' }, return: { place: 'klia_t2' } }, { ...options, kliaEnabled: false }, startsAt)).toBe('KLIA_UNAVAILABLE');
    expect(tripIssue({ pickup: address(1000), return: { place: 'host' } }, { ...options, deliveryEnabled: false }, startsAt)).toBe('DELIVERY_UNAVAILABLE');
  });

  it('refuses an address leg without its address, place or distance, and an unknown place', () => {
    for (const leg of [
      { place: 'address' as const, place_id: 'pl_1', distance_m: 1000 },
      { place: 'address' as const, address: '1 Jalan Ujian', distance_m: 1000 },
      { place: 'address' as const, address: '1 Jalan Ujian', place_id: 'pl_1' },
      { place: 'address' as const, address: '1 Jalan Ujian', place_id: 'pl_1', distance_m: -1 },
      { place: 'address' as const, address: '1 Jalan Ujian', place_id: 'pl_1', distance_m: 10.5 },
      { place: 'address' as const, address: '  ', place_id: 'pl_1', distance_m: 1000 },
    ]) {
      expect(tripIssue({ pickup: leg, return: { place: 'host' } }, options, startsAt), JSON.stringify(leg)).toBe('INVALID_TRIP');
    }
    expect(tripIssue({ pickup: { place: 'airport' as never }, return: { place: 'host' } }, options, startsAt)).toBe('INVALID_TRIP');
  });

  it('needs a flight number and an arrival time for a KLIA pickup', () => {
    expect(tripIssue(kliaPickup(), options, startsAt)).toBeNull();
    expect(tripIssue(kliaPickup({ flight_number: undefined }), options, startsAt)).toBe('FLIGHT_REQUIRED');
    expect(tripIssue(kliaPickup({ flight_number: 'not a flight' }), options, startsAt)).toBe('FLIGHT_REQUIRED');
    expect(tripIssue(kliaPickup({ flight_arrives_at: undefined }), options, startsAt)).toBe('FLIGHT_REQUIRED');
  });

  it('takes an arrival from 12 hours before pickup up to the pickup itself', () => {
    const arriving = (offset: number) => kliaPickup({ flight_arrives_at: new Date(startsAt.getTime() + offset).toISOString() });
    expect(tripIssue(arriving(0), options, startsAt)).toBeNull();
    expect(tripIssue(arriving(-12 * hour), options, startsAt)).toBeNull();
    expect(tripIssue(arriving(minute), options, startsAt)).toBe('FLIGHT_TIME');
    expect(tripIssue(arriving(-12 * hour - minute), options, startsAt)).toBe('FLIGHT_TIME');
  });

  it('takes an optional departure flight on a KLIA return, but not a malformed one', () => {
    const back = (n?: string): Trip => ({ pickup: { place: 'host' }, return: { place: 'klia_t1' }, return_flight_number: n });
    expect(tripIssue(back(), options, startsAt)).toBeNull();
    expect(tripIssue(back('ak 52'), options, startsAt)).toBeNull();
    expect(tripIssue(back('???'), options, startsAt)).toBe('INVALID_TRIP');
  });
});

describe('flightArrivalIssue', () => {
  it('names an arrival after pickup and one more than 12 hours before it', () => {
    expect(flightArrivalIssue(new Date(startsAt.getTime() + minute), startsAt)).toBe('after_pickup');
    expect(flightArrivalIssue(new Date(startsAt.getTime() - 12 * hour), startsAt)).toBeNull();
    expect(flightArrivalIssue(new Date(startsAt.getTime() - 12 * hour - minute), startsAt)).toBe('too_early');
    expect(flightArrivalIssue(startsAt, startsAt)).toBeNull();
  });
});

describe('normaliseFlightNumber', () => {
  it('upper-cases and closes up a flight number', () => {
    expect(normaliseFlightNumber(' mh 123 ')).toBe('MH123');
    expect(normaliseFlightNumber('d7 2615')).toBe('D72615');
    expect(normaliseFlightNumber('od1234a')).toBe('OD1234A');
  });

  it('refuses what is not a flight number', () => {
    expect(normaliseFlightNumber('')).toBeNull();
    expect(normaliseFlightNumber('MH')).toBeNull();
    expect(normaliseFlightNumber('MH123456')).toBeNull();
    expect(normaliseFlightNumber('M-123')).toBeNull();
  });
});

describe('effectiveOptions', () => {
  const car = {
    klia_enabled: true,
    klia_fee_sen: 9000,
    delivery_enabled: true,
    delivery_base_fee_sen: 2000,
    delivery_per_km_sen: 100,
    delivery_max_km: 80,
  };
  const caps = { klia_fee_cap_sen: 8000, delivery_base_fee_cap_sen: 3000, delivery_per_km_cap_sen: 200, delivery_max_km_cap: 50 };

  it('takes the lower of each car value and its cap', () => {
    expect(effectiveOptions(car, caps)).toEqual({
      kliaEnabled: true,
      kliaFeeSen: 8000,
      deliveryEnabled: true,
      baseFeeSen: 2000,
      perKmSen: 100,
      maxKm: 50,
    });
  });

  it('keeps the switches as the car has them', () => {
    expect(effectiveOptions({ ...car, klia_enabled: false, delivery_enabled: false }, caps)).toMatchObject({ kliaEnabled: false, deliveryEnabled: false });
  });
});

describe('placeLabel', () => {
  it('names each place in both languages, and an address by itself', () => {
    expect(placeLabel({ place: 'host' }, 'ms')).toBe('Lokasi tuan rumah');
    expect(placeLabel({ place: 'host' }, 'en')).toBe("Host's location");
    expect(placeLabel({ place: 'klia_t1' }, 'en')).toBe('KLIA Terminal 1');
    expect(placeLabel({ place: 'klia_t2' }, 'ms')).toBe('KLIA Terminal 2');
    expect(placeLabel(address(1000), 'en')).toBe('1 Jalan Ujian, Bangi');
  });
});
