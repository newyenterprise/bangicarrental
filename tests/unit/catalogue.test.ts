import { describe, expect, it, vi } from 'vitest';
import { KNOWN_CODES, errorCode, listPublicCars } from '@/lib/catalogue';
import { en } from '@/lib/i18n/en';
import { ms } from '@/lib/i18n/ms';
import { fakeSupabase } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));

describe('booking error codes', () => {
  it('has a visible message in both languages for every code the booking functions can raise', () => {
    for (const dict of [ms, en]) {
      const messages = dict.errors as Record<string, string>;
      for (const code of KNOWN_CODES) expect(messages[code], code).toBeTruthy();
    }
  });

  it('knows the codes of the per-car functions and no longer the per-model one', () => {
    for (const code of ['VEHICLE_NOT_BOOKABLE', 'COMMUNITY_CLOSED', 'OWN_VEHICLE', 'DOCS_EXPIRE']) expect(KNOWN_CODES).toContain(code);
    expect(KNOWN_CODES).not.toContain('MODEL_NOT_BOOKABLE');
  });

  it('reads the code out of a database error message and falls back to generic', () => {
    expect(errorCode('OWN_VEHICLE')).toBe('OWN_VEHICLE');
    expect(errorCode('P0001: DOCS_EXPIRE')).toBe('DOCS_EXPIRE');
    expect(errorCode('something else')).toBe('generic');
    expect(errorCode(undefined)).toBe('generic');
  });

  it('knows the trip codes, and never mistakes one that contains another for it', () => {
    for (const code of ['KLIA_UNAVAILABLE', 'DELIVERY_UNAVAILABLE', 'TOO_FAR', 'FLIGHT_REQUIRED', 'FLIGHT_TIME', 'INVALID_TRIP', 'PRICE_CHANGED']) {
      expect(KNOWN_CODES).toContain(code);
      expect(errorCode(code)).toBe(code);
    }
    expect(errorCode('UNAVAILABLE')).toBe('UNAVAILABLE');
  });
});

describe('place filters', () => {
  const rows = [
    { id: 'a', klia_enabled: true, delivery_enabled: false },
    { id: 'b', klia_enabled: false, delivery_enabled: true },
    { id: 'c', klia_enabled: true, delivery_enabled: true },
    { id: 'd', klia_enabled: false, delivery_enabled: false },
  ];
  // Answers public_vehicles as the database would: only the rows that match every eq filter.
  const serve = () => {
    const fake = fakeSupabase((call) => ({
      data: rows.filter((row) => call.filters.every(([kind, column, value]) => kind !== 'eq' || (row as Record<string, unknown>)[column] === value)),
    }));
    state.client = fake.client;
    return fake;
  };

  it('lists only the cars that offer KLIA when asked for KLIA', async () => {
    serve();
    expect((await listPublicCars({ klia: true }, null)).map((car) => car.id)).toEqual(['a', 'c']);
  });

  it('lists only the cars that deliver when asked for delivery, and both filters together', async () => {
    serve();
    expect((await listPublicCars({ delivery: true }, null)).map((car) => car.id)).toEqual(['b', 'c']);
    expect((await listPublicCars({ klia: true, delivery: true }, null)).map((car) => car.id)).toEqual(['c']);
    expect((await listPublicCars({}, null)).map((car) => car.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});
