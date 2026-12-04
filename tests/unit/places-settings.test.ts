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
beforeEach(() => {
  vi.clearAllMocks();
  state.settings = { ...stored };
  const fake = fakeSupabase(() => ({}));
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

  it('says nothing changed when nothing did', async () => {
    expect((await savePlacesSettingsAction({}, form())).ok?.[1]).toBe('Nothing changed.');
    expect(update()).toBeUndefined();
  });
});
