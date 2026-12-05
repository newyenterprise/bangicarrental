import 'server-only';
import { headers } from 'next/headers';
import { placesAgreementReady } from './launch';
import { MapsUnavailable, placeDetails, roadDistanceMeters, type LatLng } from './maps';
import { clientKey, takeToken } from './rate-limit';
import { createServiceClient } from './supabase/server';
import { parseKlLocal } from './time';
import { PLACE_KINDS, SESSION_TOKEN, type PlaceKind, type Trip, type TripCode, type TripLeg } from './trip-rules';

/**
 * The places a renter chose on the book page, as they travel in its address and in the booking form: a place kind
 * per direction, the Google place id of an address leg, and the flights of a KLIA leg. The arrival time is the
 * Kuala Lumpur local time the renter typed (a datetime-local value). Nothing here is trusted: resolveTrip looks the
 * address up again and the database prices and checks the whole trip.
 */
export type TripInput = {
  pickup: PlaceKind;
  pickupPlaceId?: string;
  /** The search session of a picked address (see SESSION_TOKEN); never logged, and not needed to book. */
  pickupSessionToken?: string;
  return: PlaceKind;
  returnPlaceId?: string;
  returnSessionToken?: string;
  flightNumber?: string;
  flightArrivesAt?: string;
  returnFlightNumber?: string;
};

/**
 * Why a trip cannot be priced: a TripCode, or what went wrong looking an address up (TOO_MANY_LOOKUPS: this client
 * has asked for too many address look-ups in the last minute). A distance is never guessed.
 */
export type TripResolveCode = TripCode | 'MAPS_UNAVAILABLE' | 'NOT_IN_MALAYSIA' | 'NO_ROUTE' | 'PLACE_NOT_FOUND' | 'TOO_MANY_LOOKUPS';

/** Where a car is kept. Read on the server only and never sent to the browser. */
export type CarHome = { id: string; home_lat: number | null; home_lng: number | null };

/** The query parameters of the book page, which the booking form posts under the same names. */
export const TRIP_PARAMS = ['pickup', 'pickup_pid', 'pickup_st', 'return', 'return_pid', 'return_st', 'flight', 'arrives', 'return_flight'] as const;

const PLACE_ID = /^[A-Za-z0-9_:.-]{1,256}$/;
const KL_LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const FLIGHT_MAX = 12;

const isKlia = (place: PlaceKind) => place === 'klia_t1' || place === 'klia_t2';
const one = (value: string | string[] | undefined) => (typeof value === 'string' ? value.trim() : '');
const kind = (value: string): PlaceKind => ((PLACE_KINDS as readonly string[]).includes(value) ? (value as PlaceKind) : 'host');

/** Whether either direction is the renter's address. */
export const hasAddressLeg = (input: TripInput) => input.pickup === 'address' || input.return === 'address';

/**
 * Reads the places from the book page's query (or the booking form). An unknown place is the host; each direction
 * keeps only what its place needs: a place id for an address, the flight number and arrival time for a KLIA pickup,
 * the optional departing flight for a KLIA return.
 */
export function readTripParams(params: Record<string, string | string[] | undefined>): TripInput {
  const input: TripInput = { pickup: kind(one(params.pickup)), return: kind(one(params.return)) };
  const pickupPlaceId = one(params.pickup_pid);
  if (input.pickup === 'address' && PLACE_ID.test(pickupPlaceId)) {
    input.pickupPlaceId = pickupPlaceId;
    // A token that is not well formed is no token: the address is then looked up without a session.
    if (SESSION_TOKEN.test(one(params.pickup_st))) input.pickupSessionToken = one(params.pickup_st);
  }
  const returnPlaceId = one(params.return_pid);
  if (input.return === 'address' && PLACE_ID.test(returnPlaceId)) {
    input.returnPlaceId = returnPlaceId;
    if (SESSION_TOKEN.test(one(params.return_st))) input.returnSessionToken = one(params.return_st);
  }
  if (isKlia(input.pickup)) {
    const flight = one(params.flight).slice(0, FLIGHT_MAX);
    if (flight) input.flightNumber = flight;
    const arrives = one(params.arrives);
    if (KL_LOCAL.test(arrives)) input.flightArrivesAt = arrives;
  }
  if (isKlia(input.return)) {
    const flight = one(params.return_flight).slice(0, FLIGHT_MAX);
    if (flight) input.returnFlightNumber = flight;
  }
  return input;
}

/** The query parameters for a trip, the inverse of readTripParams: for links back to the page and the booking form. */
export function tripParams(input: TripInput): Record<string, string> {
  const params: Record<string, string> = { pickup: input.pickup, return: input.return };
  if (input.pickupPlaceId) params.pickup_pid = input.pickupPlaceId;
  if (input.pickupSessionToken) params.pickup_st = input.pickupSessionToken;
  if (input.returnPlaceId) params.return_pid = input.returnPlaceId;
  if (input.returnSessionToken) params.return_st = input.returnSessionToken;
  if (input.flightNumber) params.flight = input.flightNumber;
  if (input.flightArrivesAt) params.arrives = input.flightArrivesAt;
  if (input.returnFlightNumber) params.return_flight = input.returnFlightNumber;
  return params;
}

/** One address leg: the place Google knows by this id, in Malaysia, and the road distance to it from the car. */
async function lookUpAddress(placeId: string, home: LatLng, sessionToken?: string): Promise<TripLeg | TripResolveCode> {
  try {
    // With the search's session token the suggestions and this look-up are billed by Google as one session.
    const place = sessionToken ? await placeDetails(placeId, sessionToken) : await placeDetails(placeId);
    if (!place) return 'PLACE_NOT_FOUND';
    if (place.countryCode !== 'MY') return 'NOT_IN_MALAYSIA';
    const metres = await roadDistanceMeters(home, place.location);
    if (metres === null) return 'NO_ROUTE';
    return { place: 'address', address: place.address, place_id: placeId, distance_m: Math.max(0, Math.ceil(metres)) };
  } catch (err) {
    // MapsUnavailable is the expected failure; anything else is noted by its kind only, never with the place.
    if (!(err instanceof MapsUnavailable)) console.error('[trip] address lookup failed', err instanceof Error ? err.name : 'error');
    return 'MAPS_UNAVAILABLE';
  }
}

/**
 * The trip to price and book, with every address leg looked up on the server now: the address Google gives for the
 * picked place and the road distance from the car's home location (distances are never cached, so each quote and
 * each booking asks again). The two directions share one lookup when they are the same place; KLIA and the host
 * need none. A KLIA pickup's arrival time goes out as an ISO time with its offset. Whether the car offers the places
 * and the distance is within its reach are the database's to decide (quote_trip).
 */
export async function resolveTrip(input: TripInput, car: CarHome): Promise<{ trip: Trip } | { code: TripResolveCode }> {
  const lookups = new Map<string, Promise<TripLeg | TripResolveCode>>();
  const leg = async (place: PlaceKind, placeId: string | undefined, sessionToken: string | undefined): Promise<TripLeg | TripResolveCode> => {
    if (place !== 'address') return { place };
    if (!placeId) return 'INVALID_TRIP';
    if (car.home_lat === null || car.home_lng === null) return 'DELIVERY_UNAVAILABLE';
    let found = lookups.get(placeId);
    if (!found) {
      found = lookUpAddress(placeId, { lat: car.home_lat, lng: car.home_lng }, sessionToken);
      lookups.set(placeId, found);
    }
    return found;
  };

  const pickup = await leg(input.pickup, input.pickupPlaceId, input.pickupSessionToken);
  if (typeof pickup === 'string') return { code: pickup };
  const ret = await leg(input.return, input.returnPlaceId, input.returnSessionToken);
  if (typeof ret === 'string') return { code: ret };

  const trip: Trip = { pickup, return: ret };
  if (isKlia(input.pickup)) {
    if (input.flightNumber) trip.flight_number = input.flightNumber;
    const arrives = parseKlLocal(input.flightArrivesAt);
    if (arrives) trip.flight_arrives_at = arrives.toISOString();
  }
  if (isKlia(input.return) && input.returnFlightNumber) trip.return_flight_number = input.returnFlightNumber;
  return { trip };
}

/**
 * How many priced trips with an address one client may ask for in a minute, on the book page and when booking
 * together. Each one is billed by Google (Place Details and a route per address), so a script reloading the book page
 * must not run up the bill; a renter choosing places and booking needs only a few.
 */
export const ADDRESS_LOOKUPS_PER_MINUTE = 20;

/**
 * Takes one address look-up from this request's client allowance (see clientKey), before Google is asked anything.
 * A trip with no address asks Google nothing and is never counted. False means refuse with TOO_MANY_LOOKUPS.
 */
export async function addressLookupAllowed(input: TripInput): Promise<boolean> {
  if (!hasAddressLeg(input)) return true;
  return takeToken(`trip:${clientKey(await headers())}`, ADDRESS_LOOKUPS_PER_MINUTE, 60_000);
}

/** Whether KLIA and address delivery may be offered now (see placesAgreementReady). Unreadable templates offer neither. */
export async function placesAllowed(): Promise<boolean> {
  const { data, error } = await createServiceClient().from('agreement_templates').select('locale, version, body, status').eq('status', 'published');
  if (error) return false;
  return placesAgreementReady((data ?? []) as { locale: string; version: number; body: string; status: string }[]);
}

/** A car's home location, read with the service client. Only the server sees it. */
export async function carHome(vehicleId: string): Promise<CarHome> {
  const { data } = await createServiceClient().from('vehicles').select('id, home_lat, home_lng').eq('id', vehicleId).maybeSingle();
  const row = data as CarHome | null;
  return { id: vehicleId, home_lat: row?.home_lat ?? null, home_lng: row?.home_lng ?? null };
}

/**
 * resolveTrip for a booking: KLIA and an address are refused while the agreement does not allow them, an address is
 * refused while this client is over its look-up allowance (addressLookupAllowed), and the car's home location is read
 * only when a direction is an address.
 */
export async function resolveTripFor(vehicleId: string, input: TripInput): Promise<{ trip: Trip } | { code: TripResolveCode }> {
  const anyPlace = input.pickup !== 'host' || input.return !== 'host';
  if (anyPlace && !(await placesAllowed())) return { code: hasAddressLeg(input) ? 'DELIVERY_UNAVAILABLE' : 'KLIA_UNAVAILABLE' };
  if (!(await addressLookupAllowed(input))) return { code: 'TOO_MANY_LOOKUPS' };
  const car = hasAddressLeg(input) ? await carHome(vehicleId) : { id: vehicleId, home_lat: null, home_lng: null };
  return resolveTrip(input, car);
}

/** The farther address leg's distance in started km, for the "too far" message. */
export function farthestKm(trip: Trip): number {
  const metres = Math.max(trip.pickup.distance_m ?? 0, trip.return.distance_m ?? 0);
  return Math.ceil(metres / 1000);
}
