import type { Settings, Vehicle } from './types';

/**
 * Where a car is handed over, in each direction: the host's own place, a KLIA
 * terminal, or the renter's address. Pickup and return are chosen separately.
 * The database's trip_fees applies the same rules in the same order (see
 * supabase/migrations/20261206000200_trip_booking.sql); keep the two in step.
 */
export const PLACE_KINDS = ['host', 'klia_t1', 'klia_t2', 'address'] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

/**
 * A Google autocomplete session token: made in the browser for one address search, sent with the suggestions and then
 * with the picked place, so Google bills the search as one session. The same pattern guards the suggestion route.
 */
export const SESSION_TOKEN = /^[A-Za-z0-9_-]{8,64}$/;

/** One direction. An address leg carries the place picked from suggestions and the server's road distance in metres. */
export type TripLeg = { place: PlaceKind; address?: string; place_id?: string; distance_m?: number };

/** A KLIA pickup needs the arriving flight; a KLIA return may name the departing one. */
export type Trip = {
  pickup: TripLeg;
  return: TripLeg;
  flight_number?: string;
  /** ISO time the flight lands. */
  flight_arrives_at?: string;
  return_flight_number?: string;
};

/** At the host both ways, free: every car offers it, and every booking made before places existed is one. */
export const HOST_TRIP: Trip = { pickup: { place: 'host' }, return: { place: 'host' } };

export type TripCode = 'KLIA_UNAVAILABLE' | 'DELIVERY_UNAVAILABLE' | 'TOO_FAR' | 'FLIGHT_REQUIRED' | 'FLIGHT_TIME' | 'INVALID_TRIP';

/** What a car offers now: each of the car's values held to the owner's cap. */
export type PlaceOptions = { kliaEnabled: boolean; kliaFeeSen: number; deliveryEnabled: boolean; baseFeeSen: number; perKmSen: number; maxKm: number };

const FLIGHT_NUMBER = /^[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?$/;
/** The earliest a flight may land before pickup. */
const ARRIVAL_WINDOW_MS = 12 * 60 * 60 * 1000;

const isKlia = (place: PlaceKind) => place === 'klia_t1' || place === 'klia_t2';

/** Upper case with the spaces taken out ("mh 123" is "MH123"), or null when it is not a flight number. */
export function normaliseFlightNumber(s: string): string | null {
  const n = s.trim().toUpperCase().replace(/\s+/g, '');
  return FLIGHT_NUMBER.test(n) ? n : null;
}

/** A flight must land no later than the pickup and no earlier than 12 hours before it. */
export function flightArrivalIssue(arrivesAt: Date, startsAt: Date): 'after_pickup' | 'too_early' | null {
  if (arrivesAt.getTime() > startsAt.getTime()) return 'after_pickup';
  if (arrivesAt.getTime() < startsAt.getTime() - ARRIVAL_WINDOW_MS) return 'too_early';
  return null;
}

/** The lower of each car value and its cap, so a lowered cap applies at once. The switches are the car's. */
export function effectiveOptions(
  car: Pick<Vehicle, 'klia_enabled' | 'klia_fee_sen' | 'delivery_enabled' | 'delivery_base_fee_sen' | 'delivery_per_km_sen' | 'delivery_max_km'>,
  settings: Pick<Settings, 'klia_fee_cap_sen' | 'delivery_base_fee_cap_sen' | 'delivery_per_km_cap_sen' | 'delivery_max_km_cap'>,
): PlaceOptions {
  return {
    kliaEnabled: car.klia_enabled,
    kliaFeeSen: Math.min(car.klia_fee_sen, settings.klia_fee_cap_sen),
    deliveryEnabled: car.delivery_enabled,
    baseFeeSen: Math.min(car.delivery_base_fee_sen, settings.delivery_base_fee_cap_sen),
    perKmSen: Math.min(car.delivery_per_km_sen, settings.delivery_per_km_cap_sen),
    maxKm: Math.min(car.delivery_max_km, settings.delivery_max_km_cap),
  };
}

/** One direction's fee: nothing at the host, the KLIA fee at either terminal, base + per km × started km to an address. */
export function legFeeSen(leg: TripLeg, o: PlaceOptions): number {
  switch (leg.place) {
    case 'host':
      return 0;
    case 'klia_t1':
    case 'klia_t2':
      return o.kliaFeeSen;
    case 'address':
      return o.baseFeeSen + o.perKmSen * Math.ceil((leg.distance_m ?? 0) / 1000);
  }
}

function legIssue(leg: TripLeg | undefined, o: PlaceOptions): TripCode | null {
  if (!leg || !(PLACE_KINDS as readonly string[]).includes(leg.place)) return 'INVALID_TRIP';
  if (isKlia(leg.place)) return o.kliaEnabled ? null : 'KLIA_UNAVAILABLE';
  if (leg.place === 'address') {
    if (!o.deliveryEnabled) return 'DELIVERY_UNAVAILABLE';
    const m = leg.distance_m;
    if (!leg.address?.trim() || !leg.place_id?.trim() || typeof m !== 'number' || !Number.isInteger(m) || m < 0) return 'INVALID_TRIP';
    if (m > o.maxKm * 1000) return 'TOO_FAR';
  }
  return null;
}

/**
 * Why a trip cannot be booked on a car, or null. In order: the pickup leg, the return leg (an unknown place or an
 * address without its address, place or a whole distance is INVALID_TRIP; KLIA or delivery the car does not offer;
 * an address past the maximum distance), then a KLIA pickup's flight (number and arrival time), then a KLIA
 * return's optional flight number.
 */
export function tripIssue(trip: Trip, o: PlaceOptions, startsAt: Date): TripCode | null {
  const legs = legIssue(trip.pickup, o) ?? legIssue(trip.return, o);
  if (legs) return legs;
  if (isKlia(trip.pickup.place)) {
    if (!trip.flight_number || !normaliseFlightNumber(trip.flight_number) || !trip.flight_arrives_at) return 'FLIGHT_REQUIRED';
    const arrives = new Date(trip.flight_arrives_at);
    if (Number.isNaN(arrives.getTime())) return 'INVALID_TRIP';
    if (flightArrivalIssue(arrives, startsAt)) return 'FLIGHT_TIME';
  }
  if (isKlia(trip.return.place) && trip.return_flight_number?.trim() && !normaliseFlightNumber(trip.return_flight_number)) {
    return 'INVALID_TRIP';
  }
  return null;
}

/** The name of a place in a language; an address leg is its address. */
export function placeLabel(leg: TripLeg, locale: 'ms' | 'en'): string {
  switch (leg.place) {
    case 'host':
      return locale === 'en' ? "Host's location" : 'Lokasi tuan rumah';
    case 'klia_t1':
      return 'KLIA Terminal 1';
    case 'klia_t2':
      return 'KLIA Terminal 2';
    case 'address':
      return leg.address ?? '';
  }
}
