import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Host, Settings, Vehicle } from '@/lib/types';
import { fakeSupabase, type FakeCall } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, settings: {} as Record<string, unknown> }));
const maps = vi.hoisted(() => {
  class MapsUnavailable extends Error {}
  return { geocode: vi.fn(), mapsMode: vi.fn(() => 'live'), MapsUnavailable };
});
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => null }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => state.settings }));
vi.mock('@/lib/maps', () => maps);

const { saveCar } = await import('@/lib/host/listings');

const MODEL_ID = '11111111-1111-4111-8111-111111111111';
const model = { id: MODEL_ID, name: 'Perodua Myvi', status: 'bookable', min_daily_rate_sen: null, max_daily_rate_sen: null, max_deposit_sen: null };
const host = { id: 'h1', display_name: 'Aina Cars', legal_name: 'Aina', is_business: false } as Host;
const actor = { id: 'u1', email: 'aina@example.test', role: 'customer' } as never;

const settings: Partial<Settings> = {
  max_vehicle_age_years: 15,
  klia_fee_cap_sen: 8000,
  delivery_base_fee_cap_sen: 3000,
  delivery_per_km_cap_sen: 200,
  delivery_max_km_cap: 50,
  klia_t1_instructions_ms: 'Pintu 3',
  klia_t1_instructions_en: 'Door 3',
  klia_t2_instructions_ms: 'Pintu 1',
  klia_t2_instructions_en: 'Door 1',
};

const existing = (over: Partial<Vehicle> = {}): Vehicle =>
  ({
    id: 'v1',
    model_id: MODEL_ID,
    host_id: 'h1',
    label: '',
    registration_no: 'WXY 1234',
    model_year: 2022,
    colour: 'Red',
    notes: '',
    active: true,
    daily_rate_sen: 15000,
    deposit_sen: 20000,
    prep_buffer_minutes: 120,
    cancellation_preset: 'moderate',
    booking_mode: 'instant',
    description_ms: '',
    description_en: '',
    area: 'Seksyen 9',
    address: '1 Jalan Mawar',
    postcode: '43650',
    pickup_instructions_ms: '',
    pickup_instructions_en: '',
    listing_status: 'listed',
    review_note: null,
    road_tax_expiry: '2031-06-01',
    insurance_expiry: '2031-06-01',
    klia_enabled: false,
    klia_fee_sen: 0,
    delivery_enabled: false,
    delivery_base_fee_sen: 0,
    delivery_per_km_sen: 0,
    delivery_max_km: 0,
    home_lat: null,
    home_lng: null,
    created_at: '2030-01-01T00:00:00Z',
    updated_at: '2030-01-01T00:00:00Z',
    ...over,
  }) as Vehicle;

function form(over: Record<string, string> = {}): FormData {
  const values: Record<string, string> = {
    model_id: MODEL_ID,
    registration_no: 'WXY 1234',
    model_year: '2022',
    colour: 'Red',
    daily_rate: '150',
    deposit: '200',
    description_ms: '',
    description_en: '',
    area: 'Seksyen 9',
    address: '1 Jalan Mawar',
    postcode: '43650',
    pickup_instructions_ms: '',
    pickup_instructions_en: '',
    prep_buffer_minutes: '120',
    cancellation_preset: 'moderate',
    booking_mode: 'instant',
    road_tax_expiry: '2031-06-01',
    insurance_expiry: '2031-06-01',
    klia_fee: '',
    delivery_base_fee: '',
    delivery_per_km: '',
    delivery_max_km: '',
    ...over,
  };
  const f = new FormData();
  for (const [key, value] of Object.entries(values)) f.set(key, value);
  return f;
}

let calls: FakeCall[];
beforeEach(() => {
  vi.clearAllMocks();
  maps.mapsMode.mockReturnValue('live');
  state.settings = { ...settings };
  const fake = fakeSupabase((call) => {
    if (call.table === 'vehicle_models') return { data: model };
    if (call.table === 'vehicles' && call.op === 'update') return { data: [{ id: 'v1' }] };
    if (call.table === 'vehicles' && call.op === 'insert') return { data: { id: 'v-new' } };
    return {};
  });
  calls = fake.calls;
  state.client = fake.client;
});

const saved = () => calls.find((c) => c.table === 'vehicles' && (c.op === 'update' || c.op === 'insert'))?.payload as Record<string, unknown> | undefined;

describe('saveCar: KLIA', () => {
  it('refuses KLIA while one of the four meeting-point instructions is empty', async () => {
    state.settings = { ...settings, klia_t2_instructions_en: '' };
    const result = await saveCar({ form: form({ klia_enabled: 'on', klia_fee: '50' }), actor, mode: 'host', host, existing: existing() });
    expect(result.state.error?.[1]).toMatch(/KLIA/);
    expect(saved()).toBeUndefined();
  });

  it('refuses an admin too, not just warns, while a meeting-point instruction is empty', async () => {
    for (const key of ['klia_t1_instructions_ms', 'klia_t1_instructions_en', 'klia_t2_instructions_ms', 'klia_t2_instructions_en']) {
      state.settings = { ...settings, [key]: '  ' };
      const result = await saveCar({ form: form({ klia_enabled: 'on', klia_fee: '50' }), actor, mode: 'admin', host, existing: existing() });
      expect(result.state.error?.[1], key).toMatch(/KLIA cannot be turned on yet/);
      expect(saved(), key).toBeUndefined();
    }
  });

  it('refuses an admin who keeps KLIA on with an empty text, but saves a car with KLIA off', async () => {
    state.settings = { ...settings, klia_t1_instructions_ms: '' };
    const kept = await saveCar({ form: form({ klia_enabled: 'on', klia_fee: '50' }), actor, mode: 'admin', host, existing: existing({ klia_enabled: true, klia_fee_sen: 5000 }) });
    expect(kept.state.error).toBeDefined();
    expect(saved()).toBeUndefined();
    const off = await saveCar({ form: form(), actor, mode: 'admin', host, existing: existing({ klia_enabled: true, klia_fee_sen: 5000 }) });
    expect(off.state.error).toBeUndefined();
    expect(saved()).toMatchObject({ klia_enabled: false });
  });

  it('refuses a KLIA fee above the cap', async () => {
    const result = await saveCar({ form: form({ klia_enabled: 'on', klia_fee: '80.01' }), actor, mode: 'host', host, existing: existing() });
    expect(result.state.error?.[1]).toMatch(/at most RM80\./);
    expect(saved()).toBeUndefined();
  });

  it('saves KLIA with a fee within the cap, in sen', async () => {
    const result = await saveCar({ form: form({ klia_enabled: 'on', klia_fee: '80' }), actor, mode: 'host', host, existing: existing() });
    expect(result.state.error).toBeUndefined();
    expect(saved()).toMatchObject({ klia_enabled: true, klia_fee_sen: 8000 });
  });

  it('only warns an admin about a fee above the cap', async () => {
    const result = await saveCar({ form: form({ klia_enabled: 'on', klia_fee: '90' }), actor, mode: 'admin', host, existing: existing() });
    expect(result.state.error).toBeUndefined();
    expect(result.state.warn?.[1]).toMatch(/at most RM80\./);
    expect(saved()).toMatchObject({ klia_enabled: true, klia_fee_sen: 9000 });
  });
});

describe('saveCar: address delivery', () => {
  const delivery = { delivery_enabled: 'on', delivery_base_fee: '20', delivery_per_km: '1.50', delivery_max_km: '30' };

  it('stores the coordinates of a found address', async () => {
    maps.geocode.mockResolvedValue({ lat: 2.9553, lng: 101.7776 });
    const result = await saveCar({ form: form(delivery), actor, mode: 'host', host, existing: existing() });
    expect(result.state.error).toBeUndefined();
    expect(maps.geocode).toHaveBeenCalledWith('1 Jalan Mawar, 43650, Malaysia');
    expect(saved()).toMatchObject({
      delivery_enabled: true,
      delivery_base_fee_sen: 2000,
      delivery_per_km_sen: 150,
      delivery_max_km: 30,
      home_lat: 2.9553,
      home_lng: 101.7776,
    });
  });

  it('refuses when the address is not found on the map', async () => {
    maps.geocode.mockResolvedValue(null);
    const result = await saveCar({ form: form(delivery), actor, mode: 'host', host, existing: existing() });
    expect(result.state.error?.[1]).toBe("The car's address could not be found on the map");
    expect(saved()).toBeUndefined();
  });

  it('refuses when Google Maps is unavailable or not configured', async () => {
    maps.geocode.mockRejectedValue(new maps.MapsUnavailable('down'));
    const down = await saveCar({ form: form(delivery), actor, mode: 'host', host, existing: existing() });
    expect(down.state.error?.[1]).toBe('Address delivery cannot be turned on right now');
    maps.mapsMode.mockReturnValue('off');
    const off = await saveCar({ form: form(delivery), actor, mode: 'admin', host, existing: existing() });
    expect(off.state.error?.[1]).toBe('Address delivery cannot be turned on right now');
    expect(saved()).toBeUndefined();
  });

  it('refuses values above the caps and a maximum distance under 1 km', async () => {
    for (const over of [{ delivery_base_fee: '30.01' }, { delivery_per_km: '2.01' }, { delivery_max_km: '51' }, { delivery_max_km: '0' }]) {
      const result = await saveCar({ form: form({ ...delivery, ...over }), actor, mode: 'host', host, existing: existing() });
      expect(result.state.error, JSON.stringify(over)).toBeDefined();
    }
    expect(maps.geocode).not.toHaveBeenCalled();
    expect(saved()).toBeUndefined();
  });

  it('does not ask Google again when only the price changed', async () => {
    const car = existing({ delivery_enabled: true, delivery_base_fee_sen: 2000, delivery_per_km_sen: 150, delivery_max_km: 30, home_lat: 2.9, home_lng: 101.7 });
    const result = await saveCar({ form: form({ ...delivery, daily_rate: '160' }), actor, mode: 'host', host, existing: car });
    expect(result.state.error).toBeUndefined();
    expect(maps.geocode).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ daily_rate_sen: 16000 });
    expect(saved()).not.toHaveProperty('home_lat');
  });

  it('asks Google again when the address changed', async () => {
    maps.geocode.mockResolvedValue({ lat: 2.97, lng: 101.75 });
    const car = existing({ delivery_enabled: true, delivery_base_fee_sen: 2000, delivery_per_km_sen: 150, delivery_max_km: 30, home_lat: 2.9, home_lng: 101.7 });
    await saveCar({ form: form({ ...delivery, address: '2 Jalan Melur' }), actor, mode: 'host', host, existing: car });
    expect(maps.geocode).toHaveBeenCalledWith('2 Jalan Melur, 43650, Malaysia');
    expect(saved()).toMatchObject({ home_lat: 2.97, home_lng: 101.75 });
  });

  it('does not ask Google when delivery stays off', async () => {
    const result = await saveCar({ form: form({ address: '2 Jalan Melur' }), actor, mode: 'host', host, existing: existing() });
    expect(result.state.error).toBeUndefined();
    expect(maps.geocode).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ delivery_enabled: false, klia_enabled: false });
  });
});
