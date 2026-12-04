import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const enqueueEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
  getSessionUser: async () => null,
}));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('@/lib/drivers', () => ({ ownerContact: async () => ({ email: 'host@example.test', locale: 'en' }) }));

const { decideListingAction } = await import('@/app/admin/listings/actions');

const CAR = '55555555-5555-4555-8555-555555555555';
const seen = '2031-01-04T00:00:00.000Z';

beforeEach(() => {
  vi.clearAllMocks();
  state.client = fakeSupabase((call) => {
    if (call.table === 'vehicles' && call.op === 'select') {
      return { data: { id: CAR, host_id: 'host-1', model_id: 'm1', registration_no: 'WXY 1234', listing_status: 'listed', updated_at: seen } };
    }
    if (call.table === 'hosts') return { data: { id: 'host-1', user_id: 'user-1', display_name: 'Aina Cars', legal_name: 'Aina', status: 'approved' } };
    if (call.table === 'vehicle_models') return { data: { id: 'm1', name: 'Perodua Myvi' } };
    if (call.table === 'vehicles' && call.op === 'update') return { data: [{ id: CAR }] };
    return {};
  }).client;
});

describe('suspending a car', () => {
  it('emails the host with the reason, in their language', async () => {
    const form = new FormData();
    for (const [k, v] of Object.entries({ vehicle_id: CAR, decision: 'suspended', note: 'Insurans palsu', seen })) form.set(k, v);
    const result = await decideListingAction({}, form);
    expect(result.ok?.[1]).toBe('Car suspended, no longer shown, and the host emailed.');
    expect(enqueueEmail).toHaveBeenCalledWith({
      dedupeKey: expect.stringMatching(new RegExp(`^listing_suspended:${CAR}:`)),
      to: 'host@example.test',
      locale: 'en',
      template: 'listing_suspended',
      data: { name: 'Aina Cars', car: 'Perodua Myvi · WXY 1234', note: 'Insurans palsu', vehicle_id: CAR },
    });
  });
});
