import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autocomplete, geocode, mapsMode, MapsUnavailable, placeDetails, roadDistanceMeters } from '@/lib/maps';

const fetchMock = vi.fn();

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  vi.stubEnv('GOOGLE_MAPS_API_KEY', 'test-key');
  vi.stubEnv('MAPS_FAKE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('mapsMode', () => {
  it('is live whenever a key is set, even with MAPS_FAKE', () => {
    vi.stubEnv('MAPS_FAKE', '1');
    expect(mapsMode()).toBe('live');
    vi.stubEnv('MAPS_FAKE', '');
    expect(mapsMode()).toBe('live');
  });

  it('is fake without a key when MAPS_FAKE is 1', () => {
    vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
    vi.stubEnv('MAPS_FAKE', '1');
    expect(mapsMode()).toBe('fake');
  });

  it('is off without a key and without MAPS_FAKE=1', () => {
    vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
    vi.stubEnv('MAPS_FAKE', '');
    expect(mapsMode()).toBe('off');
    vi.stubEnv('MAPS_FAKE', 'true');
    expect(mapsMode()).toBe('off');
  });
});

describe('live autocomplete', () => {
  it('asks Places (New) for Malaysian places with the key in a header', async () => {
    fetchMock.mockResolvedValue(reply({ suggestions: [] }));
    await autocomplete('bangi', 'token-1234', 'ms');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Goog-Api-Key']).toBe('test-key');
    expect(String(url)).not.toContain('test-key');
    const body = JSON.parse(init.body);
    expect(body.includedRegionCodes).toEqual(['my']);
    expect(body.input).toBe('bangi');
    expect(body.sessionToken).toBe('token-1234');
    expect(body.languageCode).toBe('ms');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps the answer and keeps at most 5 suggestions', async () => {
    const suggestions = Array.from({ length: 8 }, (_, i) => ({ placePrediction: { placeId: `p${i}`, text: { text: `Place ${i}` } } }));
    suggestions.splice(1, 0, { queryPrediction: { text: { text: 'a query' } } } as never);
    fetchMock.mockResolvedValue(reply({ suggestions }));
    const result = await autocomplete('place', 'token-1234', 'en');
    expect(result).toHaveLength(5);
    expect(result[0]).toEqual({ placeId: 'p0', text: 'Place 0' });
    expect(result[1]).toEqual({ placeId: 'p1', text: 'Place 1' });
  });

  it('returns an empty list when Google has no suggestions', async () => {
    fetchMock.mockResolvedValue(reply({}));
    expect(await autocomplete('zzz', 'token-1234', 'en')).toEqual([]);
  });

  it('throws MapsUnavailable on a 500 answer', async () => {
    fetchMock.mockResolvedValue(reply({ error: 'boom' }, 500));
    await expect(autocomplete('bangi', 'token-1234', 'en')).rejects.toBeInstanceOf(MapsUnavailable);
  });

  it('throws MapsUnavailable when the request is aborted', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(autocomplete('bangi', 'token-1234', 'en')).rejects.toBeInstanceOf(MapsUnavailable);
  });

  it('does not put the key in the error message', async () => {
    fetchMock.mockResolvedValue(reply({}, 403));
    await expect(autocomplete('bangi', 'token-1234', 'en')).rejects.not.toThrow(/test-key/);
  });

  it('throws MapsUnavailable when nothing is configured', async () => {
    vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
    await expect(autocomplete('bangi', 'token-1234', 'en')).rejects.toBeInstanceOf(MapsUnavailable);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('live placeDetails', () => {
  it('reads the country from the country address component', async () => {
    fetchMock.mockResolvedValue(
      reply({
        id: 'abc',
        formattedAddress: '1 Jalan Satu, 43650 Bandar Baru Bangi, Selangor, Malaysia',
        location: { latitude: 2.9, longitude: 101.78 },
        addressComponents: [
          { longText: 'Selangor', shortText: 'Selangor', types: ['administrative_area_level_1'] },
          { longText: 'Malaysia', shortText: 'MY', types: ['country', 'political'] },
        ],
      }),
    );
    const place = await placeDetails('abc', 'token-1234');
    expect(place).toEqual({
      placeId: 'abc',
      address: '1 Jalan Satu, 43650 Bandar Baru Bangi, Selangor, Malaysia',
      location: { lat: 2.9, lng: 101.78 },
      countryCode: 'MY',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('https://places.googleapis.com/v1/places/abc');
    expect(String(url)).toContain('sessionToken=token-1234');
    expect(init.headers['X-Goog-FieldMask']).toBe('id,formattedAddress,location,addressComponents');
    expect(init.headers['X-Goog-Api-Key']).toBe('test-key');
  });

  it('returns null for an unknown place', async () => {
    fetchMock.mockResolvedValue(reply({ error: { status: 'NOT_FOUND' } }, 404));
    expect(await placeDetails('nope')).toBeNull();
  });

  it('returns null for a malformed place id, which Google answers with 400', async () => {
    fetchMock.mockResolvedValue(reply({ error: { code: 400, message: 'Not a valid Place ID: x', status: 'INVALID_ARGUMENT' } }, 400));
    expect(await placeDetails('x')).toBeNull();
  });

  it('still throws MapsUnavailable on a 400 about the key, so a bad key is not taken for an unknown place', async () => {
    fetchMock.mockResolvedValue(
      reply({ error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }, 400),
    );
    await expect(placeDetails('abc')).rejects.toBeInstanceOf(MapsUnavailable);
  });

  it('throws MapsUnavailable on other errors', async () => {
    fetchMock.mockResolvedValue(reply({}, 503));
    await expect(placeDetails('abc')).rejects.toBeInstanceOf(MapsUnavailable);
  });
});

describe('live geocode', () => {
  it('limits the search to Malaysia and returns the first location', async () => {
    fetchMock.mockResolvedValue(reply({ status: 'OK', results: [{ geometry: { location: { lat: 2.95, lng: 101.77 } } }] }));
    expect(await geocode('Jalan 1, 43000 Kajang')).toEqual({ lat: 2.95, lng: 101.77 });
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('https://maps.googleapis.com/maps/api/geocode/json');
    expect(url.searchParams.get('components')).toBe('country:MY');
    expect(url.searchParams.get('address')).toBe('Jalan 1, 43000 Kajang');
    expect(url.searchParams.get('key')).toBe('test-key');
  });

  it('returns null when nothing is found', async () => {
    fetchMock.mockResolvedValue(reply({ status: 'ZERO_RESULTS', results: [] }));
    expect(await geocode('nowhere')).toBeNull();
  });

  it('throws MapsUnavailable when Google refuses with a status error', async () => {
    fetchMock.mockResolvedValue(reply({ status: 'REQUEST_DENIED', results: [] }));
    await expect(geocode('x')).rejects.toBeInstanceOf(MapsUnavailable);
  });

  it('throws MapsUnavailable on a 500 answer', async () => {
    fetchMock.mockResolvedValue(reply({}, 500));
    await expect(geocode('x')).rejects.toBeInstanceOf(MapsUnavailable);
  });
});

describe('live roadDistanceMeters', () => {
  const from = { lat: 2.9, lng: 101.7 };
  const to = { lat: 3.1, lng: 101.6 };

  it('returns the distance of the first route', async () => {
    fetchMock.mockResolvedValue(reply({ routes: [{ distanceMeters: 23_456 }] }));
    expect(await roadDistanceMeters(from, to)).toBe(23_456);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(init.headers['X-Goog-FieldMask']).toBe('routes.distanceMeters');
    expect(init.headers['X-Goog-Api-Key']).toBe('test-key');
    const body = JSON.parse(init.body);
    expect(body.travelMode).toBe('DRIVE');
    expect(body.origin.location.latLng).toEqual({ latitude: 2.9, longitude: 101.7 });
    expect(body.destination.location.latLng).toEqual({ latitude: 3.1, longitude: 101.6 });
  });

  it('returns null when there is no route', async () => {
    fetchMock.mockResolvedValue(reply({ routes: [] }));
    expect(await roadDistanceMeters(from, to)).toBeNull();
    fetchMock.mockResolvedValue(reply({}));
    expect(await roadDistanceMeters(from, to)).toBeNull();
  });

  it('throws MapsUnavailable on a 500 answer', async () => {
    fetchMock.mockResolvedValue(reply({}, 500));
    await expect(roadDistanceMeters(from, to)).rejects.toBeInstanceOf(MapsUnavailable);
  });
});

describe('fake mode', () => {
  beforeEach(() => {
    vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
    vi.stubEnv('MAPS_FAKE', '1');
  });

  it('never calls the network', async () => {
    await autocomplete('bangi', 'token-1234', 'en');
    await placeDetails('fake:bangi-1');
    await geocode('43650 Bangi');
    await roadDistanceMeters({ lat: 2.9, lng: 101.7 }, { lat: 3.1, lng: 101.6 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('filters the fixed places by the input, ignoring case', async () => {
    const result = await autocomplete('KAJANG', 'token-1234', 'en');
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((r) => r.text.toLowerCase().includes('kajang'))).toBe(true);
    expect(result[0].placeId).toMatch(/^fake:/);
  });

  it('returns at least the first place for any input of 3 or more characters', async () => {
    const result = await autocomplete('qqq', 'token-1234', 'en');
    expect(result.length).toBeGreaterThanOrEqual(1);
    expect(result[0].placeId).toBe('fake:bangi-1');
  });

  it('knows places in Bangi, Kajang, Putrajaya, Kuala Lumpur and Johor Bahru', async () => {
    const all = await Promise.all(['fake:bangi-1', 'fake:bangi-2', 'fake:kajang-1', 'fake:putrajaya-1', 'fake:kl-1', 'fake:jb-1'].map((id) => placeDetails(id)));
    for (const place of all) {
      expect(place).not.toBeNull();
      expect(place!.countryCode).toBe('MY');
    }
    expect(all[5]!.address).toMatch(/Johor/);
  });

  it('has a Singapore place that is not in Malaysia', async () => {
    const place = await placeDetails('fake:singapore');
    expect(place?.countryCode).toBe('SG');
  });

  it('returns null for an unknown id', async () => {
    expect(await placeDetails('fake:nowhere')).toBeNull();
  });

  it('geocodes an address with a 43xxx postcode to Bangi, and nothing else', async () => {
    const bangi = await placeDetails('fake:bangi-1');
    expect(await geocode('12 Jalan Satu, 43650 Bandar Baru Bangi')).toEqual(bangi!.location);
    expect(await geocode('12 Jalan Satu, 50000 Kuala Lumpur')).toBeNull();
    expect(await geocode('no postcode here')).toBeNull();
    expect(await geocode('Lot 143650 Jalan')).toBeNull();
  });

  it('answers the road distance as the straight line times 1.3, in whole metres', async () => {
    const a = { lat: 2.9, lng: 101.78 };
    const b = { lat: 3.1, lng: 101.78 };
    const metres = await roadDistanceMeters(a, b);
    // 0.2 degrees of latitude is about 22 239 m.
    expect(metres).toBeGreaterThan(28_000);
    expect(metres).toBeLessThan(29_500);
    expect(Number.isInteger(metres)).toBe(true);
    expect(await roadDistanceMeters(a, a)).toBe(0);
  });
});

describe('mode off', () => {
  it('throws MapsUnavailable from every call', async () => {
    vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
    vi.stubEnv('MAPS_FAKE', '');
    await expect(autocomplete('bangi', 'token-1234', 'en')).rejects.toBeInstanceOf(MapsUnavailable);
    await expect(placeDetails('x')).rejects.toBeInstanceOf(MapsUnavailable);
    await expect(geocode('x')).rejects.toBeInstanceOf(MapsUnavailable);
    await expect(roadDistanceMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 1 })).rejects.toBeInstanceOf(MapsUnavailable);
  });
});
