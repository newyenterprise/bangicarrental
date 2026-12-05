import { beforeEach, describe, expect, it, vi } from 'vitest';

const maps = vi.hoisted(() => {
  class MapsUnavailable extends Error {}
  return {
    MapsUnavailable,
    placeDetails: vi.fn(),
    roadDistanceMeters: vi.fn(),
  };
});
vi.mock('@/lib/maps', () => maps);
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => null }));
const request = vi.hoisted(() => ({ headers: {} as Record<string, string> }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(request.headers) }));

const { ADDRESS_LOOKUPS_PER_MINUTE, addressLookupAllowed, readTripParams, resolveTrip } = await import('@/lib/trip');

const CAR = { id: '33333333-3333-4333-8333-333333333333', home_lat: 2.9553, home_lng: 101.7776 };
const bangi = { placeId: 'pl_bangi', address: 'Seksyen 9, 43650 Bandar Baru Bangi, Selangor, Malaysia', location: { lat: 2.97, lng: 101.75 }, countryCode: 'MY' };
const orchard = { placeId: 'pl_sg', address: 'Orchard Road, Singapore', location: { lat: 1.3, lng: 103.83 }, countryCode: 'SG' };

beforeEach(() => {
  vi.clearAllMocks();
  maps.placeDetails.mockResolvedValue(bangi);
  maps.roadDistanceMeters.mockResolvedValue(12_345);
});

describe('readTripParams', () => {
  it('reads both places, the place ids and the flights from the query', () => {
    expect(
      readTripParams({ pickup: 'klia_t2', return: 'address', return_pid: 'pl_bangi', flight: 'mh 123', arrives: '2031-01-03T09:00' }),
    ).toEqual({ pickup: 'klia_t2', return: 'address', returnPlaceId: 'pl_bangi', flightNumber: 'mh 123', flightArrivesAt: '2031-01-03T09:00' });
    expect(readTripParams({ pickup: 'address', pickup_pid: 'pl_bangi', return: 'klia_t1', return_flight: 'AK61' })).toEqual({
      pickup: 'address',
      pickupPlaceId: 'pl_bangi',
      return: 'klia_t1',
      returnFlightNumber: 'AK61',
    });
  });

  it('turns an unknown place into the host', () => {
    expect(readTripParams({ pickup: 'boat', return: '' })).toEqual({ pickup: 'host', return: 'host' });
    expect(readTripParams({})).toEqual({ pickup: 'host', return: 'host' });
  });

  it('keeps only what each place needs, and an arrival time only in the form the page gives it', () => {
    expect(readTripParams({ pickup: 'klia_t1', return: 'host', flight: 'MH1', arrives: '2031-01-03T09:00:00+08:00' })).toEqual({ pickup: 'klia_t1', return: 'host', flightNumber: 'MH1' });
    expect(readTripParams({ pickup: 'host', pickup_pid: 'pl_bangi', flight: 'MH1', arrives: '2031-01-03T09:00', return: 'klia_t1', return_pid: 'pl_x' })).toEqual({
      pickup: 'host',
      return: 'klia_t1',
    });
  });
});

describe('the address search session token', () => {
  it('is read with its address leg when it is well formed', () => {
    expect(readTripParams({ pickup: 'address', pickup_pid: 'pl_bangi', pickup_st: '0b9f2c1e-7a4d-4c1b-9e55-aa11bb22cc33', return: 'address', return_pid: 'pl_x', return_st: 'abcdefgh' })).toEqual({
      pickup: 'address',
      pickupPlaceId: 'pl_bangi',
      pickupSessionToken: '0b9f2c1e-7a4d-4c1b-9e55-aa11bb22cc33',
      return: 'address',
      returnPlaceId: 'pl_x',
      returnSessionToken: 'abcdefgh',
    });
  });

  it('is dropped when it is malformed, too short or long, or has no address leg to go with', () => {
    for (const bad of ['short', 'has space in it', 'bad/chars+here', 'x'.repeat(65), '']) {
      expect(readTripParams({ pickup: 'address', pickup_pid: 'pl_bangi', pickup_st: bad, return: 'host' }), bad).toEqual({ pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' });
    }
    expect(readTripParams({ pickup: 'host', return: 'host', pickup_st: 'abcdefgh', return_st: 'abcdefgh' })).toEqual({ pickup: 'host', return: 'host' });
    expect(readTripParams({ pickup: 'address', return: 'host', pickup_st: 'abcdefgh' })).toEqual({ pickup: 'address', return: 'host' });
  });

  it('is handed to the place look-up of its own leg, and only when valid', async () => {
    await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_bangi', pickupSessionToken: 'abcdefgh', return: 'address', returnPlaceId: 'pl_other', returnSessionToken: 'ijklmnop' }, CAR);
    expect(maps.placeDetails).toHaveBeenCalledWith('pl_bangi', 'abcdefgh');
    expect(maps.placeDetails).toHaveBeenCalledWith('pl_other', 'ijklmnop');
    maps.placeDetails.mockClear();
    await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' }, CAR);
    expect(maps.placeDetails).toHaveBeenCalledWith('pl_bangi');
  });

  it('travels from the query to the look-up, and a bad one only means no session', async () => {
    const withToken = readTripParams({ pickup: 'address', pickup_pid: 'pl_bangi', pickup_st: 'abcdefgh', return: 'host' });
    await resolveTrip(withToken, CAR);
    expect(maps.placeDetails).toHaveBeenLastCalledWith('pl_bangi', 'abcdefgh');
    const forged = readTripParams({ pickup: 'address', pickup_pid: 'pl_bangi', pickup_st: 'a b&sessionToken=x', return: 'host' });
    await resolveTrip(forged, CAR);
    expect(maps.placeDetails).toHaveBeenLastCalledWith('pl_bangi');
  });
});

describe('resolveTrip', () => {
  it('asks Google for an address leg: the address it gives and the road distance from the car', async () => {
    const result = await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' }, CAR);
    expect(result).toEqual({
      trip: { pickup: { place: 'address', address: bangi.address, place_id: 'pl_bangi', distance_m: 12_345 }, return: { place: 'host' } },
    });
    expect(maps.roadDistanceMeters).toHaveBeenCalledWith({ lat: CAR.home_lat, lng: CAR.home_lng }, bangi.location);
  });

  it('refuses an address outside Malaysia', async () => {
    maps.placeDetails.mockResolvedValue(orchard);
    expect(await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_sg', return: 'host' }, CAR)).toEqual({ code: 'NOT_IN_MALAYSIA' });
    expect(maps.roadDistanceMeters).not.toHaveBeenCalled();
  });

  it('refuses the address, never guessing, when Google is not available', async () => {
    maps.placeDetails.mockRejectedValue(new maps.MapsUnavailable('down'));
    expect(await resolveTrip({ pickup: 'host', return: 'address', returnPlaceId: 'pl_bangi' }, CAR)).toEqual({ code: 'MAPS_UNAVAILABLE' });
    maps.placeDetails.mockResolvedValue(bangi);
    maps.roadDistanceMeters.mockRejectedValue(new maps.MapsUnavailable('timeout'));
    expect(await resolveTrip({ pickup: 'host', return: 'address', returnPlaceId: 'pl_bangi' }, CAR)).toEqual({ code: 'MAPS_UNAVAILABLE' });
  });

  it('refuses an address with no road to it', async () => {
    maps.roadDistanceMeters.mockResolvedValue(null);
    expect(await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' }, CAR)).toEqual({ code: 'NO_ROUTE' });
  });

  it('refuses a place Google does not know', async () => {
    maps.placeDetails.mockResolvedValue(null);
    expect(await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_gone', return: 'host' }, CAR)).toEqual({ code: 'PLACE_NOT_FOUND' });
  });

  it('looks the same place up once when it is both the pickup and the return', async () => {
    const result = await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'address', returnPlaceId: 'pl_bangi' }, CAR);
    expect(maps.placeDetails).toHaveBeenCalledTimes(1);
    expect(maps.roadDistanceMeters).toHaveBeenCalledTimes(1);
    expect('trip' in result && result.trip.return).toEqual({ place: 'address', address: bangi.address, place_id: 'pl_bangi', distance_m: 12_345 });
  });

  it('needs no lookup for KLIA, and sends the arrival time with its offset', async () => {
    const result = await resolveTrip({ pickup: 'klia_t1', return: 'klia_t2', flightNumber: 'MH123', flightArrivesAt: '2031-01-03T09:00', returnFlightNumber: 'AK61' }, CAR);
    expect(result).toEqual({
      trip: {
        pickup: { place: 'klia_t1' },
        return: { place: 'klia_t2' },
        flight_number: 'MH123',
        flight_arrives_at: '2031-01-03T01:00:00.000Z',
        return_flight_number: 'AK61',
      },
    });
    expect(maps.placeDetails).not.toHaveBeenCalled();
    expect(maps.roadDistanceMeters).not.toHaveBeenCalled();
  });

  it('refuses an address leg with no place picked, or on a car with no home location', async () => {
    expect(await resolveTrip({ pickup: 'address', return: 'host' }, CAR)).toEqual({ code: 'INVALID_TRIP' });
    expect(await resolveTrip({ pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' }, { ...CAR, home_lat: null })).toEqual({ code: 'DELIVERY_UNAVAILABLE' });
    expect(maps.placeDetails).not.toHaveBeenCalled();
  });
});

describe('addressLookupAllowed', () => {
  const address = { pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' } as const;

  it('lets a client look addresses up a few times a minute, then refuses, whatever x-forwarded-for it sends', async () => {
    for (let i = 0; i < ADDRESS_LOOKUPS_PER_MINUTE; i += 1) {
      request.headers = { 'x-real-ip': `192.0.2.${i}`, 'cf-connecting-ip': '198.51.100.30', 'x-forwarded-for': `192.0.2.${i}, 104.16.1.1` };
      expect(await addressLookupAllowed(address)).toBe(true);
    }
    request.headers = { 'x-real-ip': '192.0.2.200', 'cf-connecting-ip': '198.51.100.30', 'x-forwarded-for': '192.0.2.200, 104.16.1.1' };
    expect(await addressLookupAllowed(address)).toBe(false);
    // Another client is not affected.
    request.headers = { 'x-forwarded-for': '104.16.1.1', 'cf-connecting-ip': '198.51.100.31' };
    expect(await addressLookupAllowed(address)).toBe(true);
  });

  it('does not let a script that reaches the origin directly get round the limit with a made-up cf-connecting-ip', async () => {
    for (let i = 0; i < ADDRESS_LOOKUPS_PER_MINUTE; i += 1) {
      request.headers = { 'x-forwarded-for': `10.9.9.${i}, 203.0.113.77`, 'x-real-ip': `104.16.1.${i}`, 'cf-connecting-ip': `198.51.100.${i}` };
      expect(await addressLookupAllowed(address)).toBe(true);
    }
    request.headers = { 'x-forwarded-for': '10.9.9.250, 203.0.113.77', 'x-real-ip': '104.16.1.250', 'cf-connecting-ip': '198.51.100.250' };
    expect(await addressLookupAllowed(address)).toBe(false);
  });

  it('never counts a trip with no address, which asks Google nothing', async () => {
    request.headers = { 'x-forwarded-for': '104.16.1.1', 'cf-connecting-ip': '198.51.100.32' };
    for (let i = 0; i < ADDRESS_LOOKUPS_PER_MINUTE * 2; i += 1) {
      expect(await addressLookupAllowed({ pickup: 'klia_t1', return: 'host', flightNumber: 'MH1' })).toBe(true);
    }
    expect(await addressLookupAllowed(address)).toBe(true);
  });
});
