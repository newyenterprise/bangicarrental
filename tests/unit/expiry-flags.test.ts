import { describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const enqueueEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => null }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));

const { flagExpiredListings } = await import('@/lib/host/expiry');

const car = (id: string) => ({
  id,
  label: '',
  model_year: 2020,
  registration_no: `REG ${id}`,
  road_tax_expiry: '2020-01-01',
  insurance_expiry: '2099-01-01',
  vehicle_models: { name: 'Nissan Serena' },
  hosts: { user_id: 'user-1', status: 'approved', display_name: 'Test Host', legal_name: 'Test Host' },
});

describe('flagExpiredListings', () => {
  it("tells the admin about every car even when one car's email cannot be queued", async () => {
    state.client = fakeSupabase((call) => (call.table === 'vehicles' ? { data: [car('car-1'), car('car-2'), car('car-3')] } : {})).client;
    enqueueEmail.mockResolvedValue(undefined).mockRejectedValueOnce(new Error('network'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await flagExpiredListings()).toBe(3);
    expect(enqueueEmail.mock.calls.map(([input]) => input.dedupeKey)).toEqual([
      'expired:car-1:road_tax:2020-01-01',
      'expired:car-2:road_tax:2020-01-01',
      'expired:car-3:road_tax:2020-01-01',
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/Test Host|REG/);
    error.mockRestore();
  });
});
