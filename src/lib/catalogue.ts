import 'server-only';
import { BUCKETS } from './storage';
import { createServiceClient } from './supabase/server';
import { parseKlLocal, toKlLocal } from './time';
import { HOST_TRIP, type Trip } from './trip-rules';
import type { PublicVehicle, Quote, VehicleModel } from './types';

/** Car types shown publicly: the filter, and "coming soon" types that have no listed car. Only public columns are selected. */
export async function getPublicModels(): Promise<VehicleModel[]> {
  const { data, error } = await createServiceClient()
    .from('vehicle_models')
    .select('id, slug, name, seats, transmission, tagline_ms, tagline_en, image_url, daily_rate_sen, deposit_sen, prep_buffer_minutes, status, sort_order')
    .in('status', ['preview', 'bookable'])
    .order('sort_order');
  if (error) throw new Error('Could not load the catalogue');
  return (data ?? []) as VehicleModel[];
}

export type Period = { from: string; to: string; start: Date; end: Date };

/** Reads ?from=&to= (datetime-local values in Kuala Lumpur time). */
export function readPeriod(params: Record<string, string | string[] | undefined>): Period | null {
  const from = typeof params.from === 'string' ? params.from : '';
  const to = typeof params.to === 'string' ? params.to : '';
  const start = parseKlLocal(from);
  const end = parseKlLocal(to);
  if (!start || !end) return null;
  return { from, to, start, end };
}

/** Sensible defaults for the date search: tomorrow 10 am to the day after, Kuala Lumpur time. */
export function defaultPeriod(leadTimeHours: number): { from: string; to: string; min: string } {
  // Rounded up to a quarter hour: browsers validate the 15-minute step relative to `min`,
  // so an unaligned minimum would make ordinary times such as 10:00 invalid.
  const QUARTER = 15 * 60_000;
  const earliest = new Date(Math.ceil((Date.now() + leadTimeHours * 3600_000) / QUARTER) * QUARTER);
  const base = toKlLocal(new Date(earliest.getTime() + 24 * 3600_000)).slice(0, 10);
  const start = new Date(`${base}T10:00:00+08:00`);
  const end = new Date(start.getTime() + 24 * 3600_000);
  return { from: toKlLocal(start), to: toKlLocal(end), min: toKlLocal(earliest) };
}

export type QuoteResult = { ok: true; quote: Quote; available: boolean } | { ok: false; code: string };

export const KNOWN_CODES = [
  'VEHICLE_NOT_BOOKABLE',
  'COMMUNITY_CLOSED',
  'OWN_VEHICLE',
  'INVALID_PERIOD',
  'LEAD_TIME',
  'TOO_LONG',
  'DOCS_EXPIRE',
  'UNAVAILABLE',
  'TOO_MANY_HOLDS',
  'INVALID_CONTACT',
  'REQUEST_ONLY',
  'INSTANT_ONLY',
  'TOO_LATE_TO_REQUEST',
  'NOT_ALLOWED',
  // The trip (supabase/migrations/20261206000200_trip_booking.sql) and the server's address lookup (lib/trip.ts).
  'KLIA_UNAVAILABLE',
  'DELIVERY_UNAVAILABLE',
  'TOO_FAR',
  'FLIGHT_REQUIRED',
  'FLIGHT_TIME',
  'INVALID_TRIP',
  'PRICE_CHANGED',
  'MAPS_UNAVAILABLE',
  'NOT_IN_MALAYSIA',
  'NO_ROUTE',
  'PLACE_NOT_FOUND',
];

/**
 * Maps a database business error to its code (see supabase/migrations/*_vehicle_booking.sql). The longest code in
 * the message wins, so KLIA_UNAVAILABLE is never read as UNAVAILABLE.
 */
export function errorCode(message: string | undefined): string {
  let found = 'generic';
  for (const code of KNOWN_CODES) if (message?.includes(code) && (found === 'generic' || code.length > found.length)) found = code;
  return found;
}

/**
 * Price and availability for one car and trip, both derived on the server (quote_trip; the host both ways when no
 * trip is given). Pass the signed-in user's id (or null) so a host is refused on their own car.
 */
export async function getQuote(vehicleId: string, period: Period, renterId: string | null, trip?: Trip): Promise<QuoteResult> {
  const db = createServiceClient();
  const range = { p_vehicle_id: vehicleId, p_starts_at: period.start.toISOString(), p_ends_at: period.end.toISOString() };
  const { data: quote, error } = await db.rpc('quote_trip', { ...range, p_renter_id: renterId, p_trip: trip ?? HOST_TRIP });
  if (error || !quote) return { ok: false, code: errorCode(error?.message) };
  const { data: available } = await db.rpc('vehicle_is_available', range);
  return { ok: true, quote: quote as Quote, available: available === true };
}

export type CarFilters = {
  modelId?: string;
  /** At least this many seats. */
  seats?: number;
  transmission?: 'automatic' | 'manual';
  maxRateSen?: number;
  /** Only cars that offer KLIA pickup and return. */
  klia?: boolean;
  /** Only cars that deliver to the renter's address. */
  delivery?: boolean;
};
export type PublicCar = PublicVehicle & { available: boolean | null };

const CAR_COLUMNS =
  'id, model_id, model_name, model_slug, seats, transmission, model_year, colour, description_ms, description_en, area, daily_rate_sen, deposit_sen, host_first_name, cover_photo_path, sort_order, is_community, klia_enabled, klia_fee_sen, delivery_enabled, delivery_base_fee_sen, delivery_per_km_sen, delivery_max_km';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Public URL of a listing photo (the bucket is public; the path comes from vehicle_photos). */
export function photoUrl(path: string): string {
  return createServiceClient().storage.from(BUCKETS.listingPhotos).getPublicUrl(path).data.publicUrl;
}

/** The picture shown for a car: its first photo, else its car type's illustration. */
export function carImage(car: Pick<PublicVehicle, 'cover_photo_path' | 'model_id'>, models: Pick<VehicleModel, 'id' | 'image_url'>[]): string {
  if (car.cover_photo_path) return photoUrl(car.cover_photo_path);
  return models.find((m) => m.id === car.model_id)?.image_url ?? '';
}

/**
 * Listed cars of approved hosts, read through the public_vehicles view (no
 * registration number, address or host id). With a period, `available` is true
 * only when the car can be quoted for it (documents valid, community switch,
 * lead time) and is free; without one it is null.
 */
export async function listPublicCars(filters: CarFilters, period: Period | null): Promise<PublicCar[]> {
  let query = createServiceClient().from('public_vehicles').select(CAR_COLUMNS);
  if (filters.modelId) query = query.eq('model_id', filters.modelId);
  if (filters.seats !== undefined) query = query.gte('seats', filters.seats);
  if (filters.transmission) query = query.eq('transmission', filters.transmission);
  if (filters.maxRateSen !== undefined) query = query.lte('daily_rate_sen', filters.maxRateSen);
  if (filters.klia) query = query.eq('klia_enabled', true);
  if (filters.delivery) query = query.eq('delivery_enabled', true);
  const { data, error } = await query.order('sort_order').order('daily_rate_sen').order('id');
  if (error) throw new Error('Could not load the cars');
  const cars = (data ?? []) as PublicVehicle[];
  if (!period) return cars.map((car) => ({ ...car, available: null }));
  return Promise.all(
    cars.map(async (car) => {
      const result = await getQuote(car.id, period, null);
      return { ...car, available: result.ok && result.available };
    }),
  );
}

/** One listed car with its photo URLs (the car type's image when it has no photo), or null when it is not listed. */
export async function getPublicCar(id: string): Promise<{ car: PublicVehicle; photos: string[] } | null> {
  if (!UUID.test(id)) return null;
  const db = createServiceClient();
  const { data, error } = await db.from('public_vehicles').select(CAR_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw new Error('Could not load the car');
  if (!data) return null;
  const car = data as PublicVehicle;
  const [{ data: photos, error: photosError }, { data: model }] = await Promise.all([
    db.from('vehicle_photos').select('storage_path').eq('vehicle_id', id).order('sort_order').order('created_at').order('id'),
    db.from('vehicle_models').select('image_url').eq('id', car.model_id).maybeSingle(),
  ]);
  if (photosError) throw new Error('Could not load the car photos');
  const urls = (photos ?? []).map((p) => photoUrl(p.storage_path as string));
  if (urls.length === 0 && model?.image_url) urls.push(model.image_url as string);
  return { car, photos: urls };
}
