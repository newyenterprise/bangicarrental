import { describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }) }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));

const { saveModelAction } = await import('@/app/admin/fleet/actions');

const MODEL = '44444444-4444-4444-8444-444444444444';
const businessCar = { registration_no: 'BIZ 1', label: '', daily_rate_sen: 35000, deposit_sen: 50000, hosts: { is_business: true } };
const communityCar = { registration_no: 'COM 1', label: '', daily_rate_sen: 35000, deposit_sen: 50000, hosts: { is_business: false } };

function form() {
  const f = new FormData();
  for (const [key, value] of Object.entries({
    model_id: MODEL, name: 'Nissan Serena', slug: 'nissan-serena', seats: '7', transmission: 'automatic',
    tagline_ms: '', tagline_en: '', sort_order: '1', status: 'bookable',
    min_daily_rate: '', max_daily_rate: '200', max_deposit: '',
  })) f.set(key, value);
  return f;
}

// Answers the cars query the way PostgREST would: an inner join on hosts filtered by hosts.is_business.
function answerWith(cars: (typeof businessCar)[]) {
  const fake = fakeSupabase((call: FakeCall) => {
    if (call.table === 'vehicles') {
      const filter = call.filters.find(([kind, column]) => kind === 'eq' && column === 'hosts.is_business');
      return { data: filter ? cars.filter((c) => c.hosts.is_business === filter[2]) : cars };
    }
    if (call.table === 'vehicle_models' && call.op === 'select') return { data: { id: MODEL, status: 'bookable' } };
    return {};
  });
  state.client = fake.client;
  return fake;
}

describe('saveModelAction: price limits against existing cars', () => {
  it("does not let the business's own cars block a new limit", async () => {
    const fake = answerWith([businessCar]);
    const result = await saveModelAction({}, form());
    expect(result.ok).toBeDefined();
    const query = fake.calls.find((c) => c.table === 'vehicles');
    expect(query && hasFilter(query, 'eq', 'hosts.is_business', false)).toBe(true);
  });

  it("still refuses a limit that a community host's listed car breaks", async () => {
    answerWith([businessCar, communityCar]);
    const result = await saveModelAction({}, form());
    expect(result.error?.[1]).toMatch(/COM 1/);
    expect(result.error?.[1]).not.toMatch(/BIZ 1/);
  });
});
