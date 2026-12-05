import { beforeEach, describe, expect, it, vi } from 'vitest';

const maps = vi.hoisted(() => ({
  mode: 'fake' as 'off' | 'fake' | 'live',
  autocomplete: vi.fn(),
}));

vi.mock('@/lib/maps', () => {
  class MapsUnavailable extends Error {}
  return { MapsUnavailable, mapsMode: () => maps.mode, autocomplete: maps.autocomplete };
});

import { GET } from '@/app/api/places/autocomplete/route';
import { MapsUnavailable } from '@/lib/maps';

let ip = 0;
const token = 'abcd1234';

function call(query: Record<string, string>, headers: Record<string, string> = { 'x-forwarded-for': `10.0.0.${(ip += 1)}` }) {
  const params = new URLSearchParams({ q: 'bangi', token, locale: 'en', ...query });
  return GET(new Request(`http://localhost/api/places/autocomplete?${params}`, { headers }));
}

beforeEach(() => {
  maps.mode = 'fake';
  maps.autocomplete.mockReset();
  maps.autocomplete.mockResolvedValue([{ placeId: 'fake:bangi-1', text: 'Bangi' }]);
});

describe('GET /api/places/autocomplete', () => {
  it('returns suggestions', async () => {
    const response = await call({});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestions: [{ placeId: 'fake:bangi-1', text: 'Bangi' }] });
    expect(maps.autocomplete).toHaveBeenCalledWith('bangi', token, 'en');
  });

  it('refuses a q shorter than 3 or longer than 120 characters', async () => {
    expect((await call({ q: 'ab' })).status).toBe(400);
    expect((await call({ q: 'x'.repeat(121) })).status).toBe(400);
    expect((await call({ q: 'x'.repeat(120) })).status).toBe(200);
  });

  it('refuses a token that is not 8 to 64 characters of letters, digits, _ and -', async () => {
    expect((await call({ token: 'short' })).status).toBe(400);
    expect((await call({ token: 'a'.repeat(65) })).status).toBe(400);
    expect((await call({ token: 'has space!' })).status).toBe(400);
    expect((await call({ token: 'a'.repeat(64) })).status).toBe(200);
    expect((await call({ token: 'Ab_-1234' })).status).toBe(200);
  });

  it('uses Malay only when asked for it', async () => {
    await call({ locale: 'ms' });
    expect(maps.autocomplete).toHaveBeenLastCalledWith('bangi', token, 'ms');
    await call({ locale: 'fr' });
    expect(maps.autocomplete).toHaveBeenLastCalledWith('bangi', token, 'en');
  });

  it('says unavailable when the mode is off, without calling Google', async () => {
    maps.mode = 'off';
    const response = await call({});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestions: [], unavailable: true });
    expect(maps.autocomplete).not.toHaveBeenCalled();
  });

  it('says unavailable when Google fails', async () => {
    maps.autocomplete.mockRejectedValue(new MapsUnavailable('down'));
    const response = await call({});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestions: [], unavailable: true });
  });

  it('answers 429 from the 31st request in a minute from one client', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.9, 10.1.1.1' };
    for (let i = 0; i < 30; i += 1) expect((await call({}, headers)).status).toBe(200);
    expect((await call({}, headers)).status).toBe(429);
    // Another client is not affected.
    expect((await call({}, { 'x-forwarded-for': '203.0.113.10' })).status).toBe(200);
  });

  it('counts a client by the address Cloudflare saw, so a new x-forwarded-for each time does not get round the limit', async () => {
    const spoofed = (i: number) => ({ 'x-real-ip': `192.0.2.${i}`, 'cf-connecting-ip': '198.51.100.20', 'x-forwarded-for': `192.0.2.${i}, 172.68.4.5` });
    for (let i = 0; i < 30; i += 1) expect((await call({}, spoofed(i))).status).toBe(200);
    expect((await call({}, spoofed(99))).status).toBe(429);
    expect(maps.autocomplete).toHaveBeenCalledTimes(30);
  });

  it('does not believe cf-connecting-ip from a connection that did not come through Cloudflare', async () => {
    const forged = (i: number) => ({ 'x-forwarded-for': `10.1.1.${i}, 203.0.113.50`, 'x-real-ip': `172.68.4.${i}`, 'cf-connecting-ip': `198.51.100.${i}` });
    for (let i = 0; i < 30; i += 1) expect((await call({}, forged(i))).status).toBe(200);
    expect((await call({}, forged(200))).status).toBe(429);
  });

  it('shares one allowance between callers with no forwarded address', async () => {
    for (let i = 0; i < 30; i += 1) expect((await call({}, {})).status).toBe(200);
    expect((await call({}, {})).status).toBe(429);
  });

  it('does not let suggestions be cached', async () => {
    const response = await call({});
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});
