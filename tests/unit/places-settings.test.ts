import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, settings: {} as Record<string, unknown> }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }) }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => state.settings, getLaunchStatus: async () => ({}) }));

const { savePlacesSettingsAction } = await import('@/app/admin/settings/actions');

const stored = {
  klia_fee_cap_sen: 8000,
  delivery_base_fee_cap_sen: 3000,
  delivery_per_km_cap_sen: 200,
  delivery_max_km_cap: 50,
  klia_t1_instructions_ms: '',
  klia_t1_instructions_en: '',
  klia_t2_instructions_ms: '',
  klia_t2_instructions_en: '',
};

function form(over: Record<string, string> = {}) {
  const values: Record<string, string> = {
    klia_fee_cap: '80.00',
    delivery_base_fee_cap: '30.00',
    delivery_per_km_cap: '2.00',
    delivery_max_km_cap: '50',
    klia_t1_instructions_ms: '',
    klia_t1_instructions_en: '',
    klia_t2_instructions_ms: '',
    klia_t2_instructions_en: '',
    ...over,
  };
  const f = new FormData();
  for (const [key, value] of Object.entries(values)) f.set(key, value);
  return f;
}

let calls: FakeCall[];
let kliaCars = 0;
beforeEach(() => {
  vi.clearAllMocks();
  kliaCars = 0;
  state.settings = { ...stored };
  const fake = fakeSupabase((call) => (call.table === 'vehicles' ? { count: kliaCars } : {}));
  calls = fake.calls;
  state.client = fake.client;
});
const update = () => calls.find((c) => c.table === 'app_settings' && c.op === 'update');

describe('savePlacesSettingsAction', () => {
  it('saves the caps in sen and the instructions, and audits the caps from and to', async () => {
    const result = await savePlacesSettingsAction({}, form({ klia_fee_cap: '70', delivery_per_km_cap: '1.50', klia_t1_instructions_en: 'Meet at door 3' }));
    expect(result.ok?.[1]).toBe('Handover places saved.');
    expect(update()?.payload).toMatchObject({ klia_fee_cap_sen: 7000, delivery_per_km_cap_sen: 150, delivery_base_fee_cap_sen: 3000, delivery_max_km_cap: 50, klia_t1_instructions_en: 'Meet at door 3' });
    expect(hasFilter(update()!, 'eq', 'id', 1)).toBe(true);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'settings.updated',
        metadata: {
          changed: ['klia_fee_cap_sen', 'delivery_per_km_cap_sen', 'klia_t1_instructions_en'],
          klia_fee_cap_sen: { from: 8000, to: 7000 },
          delivery_per_km_cap_sen: { from: 200, to: 150 },
        },
      }),
    );
  });

  it('refuses a cap out of range or an unreadable amount, and saves nothing', async () => {
    const cases: Record<string, string>[] = [{ klia_fee_cap: '1000.01' }, { delivery_per_km_cap: '100.01' }, { delivery_max_km_cap: '0' }, { delivery_max_km_cap: '301' }, { delivery_base_fee_cap: 'abc' }];
    for (const over of cases) {
      const result = await savePlacesSettingsAction({}, form(over));
      expect(result.error, JSON.stringify(over)).toBeDefined();
    }
    expect(update()).toBeUndefined();
  });

  describe('the KLIA meeting-point texts', () => {
    const filled = { klia_t1_instructions_ms: 'Pintu 3', klia_t1_instructions_en: 'Door 3', klia_t2_instructions_ms: 'Pintu 1', klia_t2_instructions_en: 'Door 1' };

    it('refuses to leave a text empty while a car offers KLIA, naming which, and saves nothing', async () => {
      kliaCars = 2;
      state.settings = { ...stored, ...filled };
      const result = await savePlacesSettingsAction({}, form({ ...filled, klia_t2_instructions_en: '   ', klia_t1_instructions_ms: '' }));
      expect(result.ok).toBeUndefined();
      expect(result.error?.[1]).toMatch(/cannot be empty while a car offers KLIA/);
      expect(result.error?.[1]).toContain('Fill in first: T1 BM');
      expect(result.error?.[1]).toContain('T1 BM');
      expect(result.error?.[1]).toContain('T2 English');
      expect(result.error?.[1]).not.toContain('T1 English');
      expect(result.error?.[0]).toContain('T1 BM');
      expect(update()).toBeUndefined();
      expect(audit).not.toHaveBeenCalled();
      const query = calls.find((c) => c.table === 'vehicles');
      expect(query && hasFilter(query, 'eq', 'klia_enabled', true)).toBe(true);
    });

    it('allows emptying them when no car is on KLIA', async () => {
      state.settings = { ...stored, ...filled };
      const result = await savePlacesSettingsAction({}, form());
      expect(result.ok?.[1]).toBe('Handover places saved.');
      expect(update()?.payload).toMatchObject({ klia_t1_instructions_ms: '', klia_t2_instructions_en: '' });
    });

    it('saves with all four filled even while cars are on KLIA, without looking for cars', async () => {
      kliaCars = 3;
      const result = await savePlacesSettingsAction({}, form(filled));
      expect(result.ok?.[1]).toBe('Handover places saved.');
      expect(update()?.payload).toMatchObject(filled);
      expect(calls.some((c) => c.table === 'vehicles')).toBe(false);
    });
  });

  it('says nothing changed when nothing did', async () => {
    expect((await savePlacesSettingsAction({}, form())).ok?.[1]).toBe('Nothing changed.');
    expect(update()).toBeUndefined();
  });
});
