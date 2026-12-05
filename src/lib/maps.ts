import 'server-only';
import { env } from './env';

/**
 * Google Maps Platform, called from the server only: Places API (New) for
 * address suggestions and details, the Geocoding API for a stored address, and
 * the Routes API for road distance. The key is sent in a header (the Geocoding
 * API takes a query parameter) and is never logged or put in an error message.
 *
 * Every live call times out after 5 seconds and throws MapsUnavailable on a
 * network error, a timeout or an error answer, so a caller can refuse the
 * address option instead of guessing a distance.
 */
export type LatLng = { lat: number; lng: number };
export type MapsMode = 'off' | 'fake' | 'live';
export type Place = { placeId: string; address: string; location: LatLng; countryCode: string };

export class MapsUnavailable extends Error {
  constructor(message = 'Google Maps is not available') {
    super(message);
    this.name = 'MapsUnavailable';
  }
}

/** `live` whenever a key is set, else `fake` when MAPS_FAKE is 1 (rehearsal and tests), else `off`. */
export function mapsMode(): MapsMode {
  if (env.googleMapsApiKey) return 'live';
  return env.mapsFake ? 'fake' : 'off';
}

const TIMEOUT_MS = 5000;
const PLACES_URL = 'https://places.googleapis.com/v1';
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';

/** One bounded call to Google. Returns the answer (any status) or throws MapsUnavailable on a network error or timeout. */
async function send(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), cache: 'no-store' });
  } catch {
    throw new MapsUnavailable('Google Maps did not answer');
  }
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new MapsUnavailable('Google Maps answered with something unreadable');
  }
}

// ---------------------------------------------------------------- fake

type FakePlace = Place & { text: string };

const FAKE_PLACES: FakePlace[] = [
  { placeId: 'fake:bangi-1', text: 'Bandar Baru Bangi, 43650 Bandar Baru Bangi, Selangor', address: 'Seksyen 9, 43650 Bandar Baru Bangi, Selangor, Malaysia', location: { lat: 2.9553, lng: 101.7776 }, countryCode: 'MY' },
  { placeId: 'fake:bangi-2', text: 'Taman Bangi Avenue, 43650 Bandar Baru Bangi, Selangor', address: 'Bangi Avenue, 43650 Bandar Baru Bangi, Selangor, Malaysia', location: { lat: 2.9708, lng: 101.7569 }, countryCode: 'MY' },
  { placeId: 'fake:kajang-1', text: 'Stesen KTM Kajang, 43000 Kajang, Selangor', address: 'Jalan Stesen, 43000 Kajang, Selangor, Malaysia', location: { lat: 2.9838, lng: 101.7903 }, countryCode: 'MY' },
  { placeId: 'fake:putrajaya-1', text: 'Presint 8, 62250 Putrajaya', address: 'Presint 8, 62250 Putrajaya, Malaysia', location: { lat: 2.9264, lng: 101.6964 }, countryCode: 'MY' },
  { placeId: 'fake:kl-1', text: 'KLCC, 50088 Kuala Lumpur', address: 'Kuala Lumpur City Centre, 50088 Kuala Lumpur, Malaysia', location: { lat: 3.1579, lng: 101.7116 }, countryCode: 'MY' },
  { placeId: 'fake:jb-1', text: 'Johor Bahru City Square, 80000 Johor Bahru, Johor', address: 'Jalan Wong Ah Fook, 80000 Johor Bahru, Johor, Malaysia', location: { lat: 1.4617, lng: 103.7634 }, countryCode: 'MY' },
];

/** Outside Malaysia: found by id only, never suggested, so the "outside Malaysia" refusal can be rehearsed. */
const FAKE_SINGAPORE: Place = { placeId: 'fake:singapore', address: 'Orchard Road, Singapore', location: { lat: 1.3048, lng: 103.8318 }, countryCode: 'SG' };

function fakePlace(placeId: string): Place | null {
  const found = placeId === FAKE_SINGAPORE.placeId ? FAKE_SINGAPORE : FAKE_PLACES.find((p) => p.placeId === placeId);
  if (!found) return null;
  return { placeId: found.placeId, address: found.address, location: found.location, countryCode: found.countryCode };
}

/** Straight-line distance in metres. */
function haversineMeters(a: LatLng, b: LatLng): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

// ---------------------------------------------------------------- calls

/** Address suggestions in Malaysia for what the renter has typed so far: at most 5. `sessionToken` groups the typing and the final details call into one billed session. */
export async function autocomplete(input: string, sessionToken: string, locale: 'ms' | 'en'): Promise<{ placeId: string; text: string }[]> {
  const mode = mapsMode();
  if (mode === 'off') throw new MapsUnavailable('Google Maps is not configured');
  if (mode === 'fake') {
    const needle = input.trim().toLowerCase();
    const matches = FAKE_PLACES.filter((p) => p.text.toLowerCase().includes(needle));
    const chosen = matches.length > 0 ? matches : needle.length >= 3 ? FAKE_PLACES.slice(0, 1) : [];
    return chosen.slice(0, 5).map((p) => ({ placeId: p.placeId, text: p.text }));
  }

  const response = await send(`${PLACES_URL}/places:autocomplete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.googleMapsApiKey },
    body: JSON.stringify({ input, sessionToken, languageCode: locale, includedRegionCodes: ['my'] }),
  });
  if (!response.ok) throw new MapsUnavailable(`Google Places answered ${response.status}`);
  const data = await readJson<{ suggestions?: { placePrediction?: { placeId?: string; text?: { text?: string } } }[] }>(response);
  const out: { placeId: string; text: string }[] = [];
  for (const suggestion of data.suggestions ?? []) {
    const prediction = suggestion.placePrediction;
    if (prediction?.placeId && prediction.text?.text) out.push({ placeId: prediction.placeId, text: prediction.text.text });
    if (out.length === 5) break;
  }
  return out;
}

/** The address, coordinates and country of a picked place; null when Google does not know the id. */
export async function placeDetails(placeId: string, sessionToken?: string): Promise<Place | null> {
  const mode = mapsMode();
  if (mode === 'off') throw new MapsUnavailable('Google Maps is not configured');
  if (mode === 'fake') return fakePlace(placeId);

  const query = sessionToken ? `?sessionToken=${encodeURIComponent(sessionToken)}` : '';
  const response = await send(`${PLACES_URL}/places/${encodeURIComponent(placeId)}${query}`, {
    headers: { 'X-Goog-Api-Key': env.googleMapsApiKey, 'X-Goog-FieldMask': 'id,formattedAddress,location,addressComponents' },
  });
  if (response.status === 404) return null;
  if (response.status === 400) {
    // A malformed place id is answered 400 rather than 404: it is a place Google does not know. A 400 about the key
    // (API_KEY_INVALID and the like) is a set-up fault, not the renter's place, so it stays "unavailable".
    const body = await response.text().catch(() => '');
    if (/API_KEY/.test(body)) throw new MapsUnavailable('Google Places answered 400 about the key');
    return null;
  }
  if (!response.ok) throw new MapsUnavailable(`Google Places answered ${response.status}`);
  const data = await readJson<{
    id?: string;
    formattedAddress?: string;
    location?: { latitude?: number; longitude?: number };
    addressComponents?: { shortText?: string; types?: string[] }[];
  }>(response);
  const country = data.addressComponents?.find((c) => c.types?.includes('country'))?.shortText;
  const { latitude, longitude } = data.location ?? {};
  if (!data.id || !data.formattedAddress || typeof latitude !== 'number' || typeof longitude !== 'number' || !country) return null;
  return { placeId: data.id, address: data.formattedAddress, location: { lat: latitude, lng: longitude }, countryCode: country.toUpperCase() };
}

/** Coordinates of a written address in Malaysia; null when nothing is found. */
export async function geocode(address: string): Promise<LatLng | null> {
  const mode = mapsMode();
  if (mode === 'off') throw new MapsUnavailable('Google Maps is not configured');
  if (mode === 'fake') return /(?<!\d)43\d{3}(?!\d)/.test(address) ? FAKE_PLACES[0].location : null;

  const params = new URLSearchParams({ address, components: 'country:MY', key: env.googleMapsApiKey });
  const response = await send(`${GEOCODE_URL}?${params}`);
  if (!response.ok) throw new MapsUnavailable(`Google Geocoding answered ${response.status}`);
  const data = await readJson<{ status?: string; results?: { geometry?: { location?: { lat?: number; lng?: number } } }[] }>(response);
  if (data.status === 'ZERO_RESULTS') return null;
  if (data.status !== 'OK') throw new MapsUnavailable(`Google Geocoding status ${data.status ?? 'unknown'}`);
  const location = data.results?.[0]?.geometry?.location;
  return typeof location?.lat === 'number' && typeof location.lng === 'number' ? { lat: location.lat, lng: location.lng } : null;
}

/** Driving distance in whole metres; null when there is no route. */
export async function roadDistanceMeters(from: LatLng, to: LatLng): Promise<number | null> {
  const mode = mapsMode();
  if (mode === 'off') throw new MapsUnavailable('Google Maps is not configured');
  if (mode === 'fake') return Math.round(haversineMeters(from, to) * 1.3);

  const point = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const response = await send(ROUTES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.googleMapsApiKey, 'X-Goog-FieldMask': 'routes.distanceMeters' },
    body: JSON.stringify({ origin: point(from), destination: point(to), travelMode: 'DRIVE' }),
  });
  if (!response.ok) throw new MapsUnavailable(`Google Routes answered ${response.status}`);
  const data = await readJson<{ routes?: { distanceMeters?: number }[] }>(response);
  const metres = data.routes?.[0]?.distanceMeters;
  // Google leaves distanceMeters out of a zero-length route.
  if (!data.routes?.length) return null;
  return typeof metres === 'number' ? metres : 0;
}
