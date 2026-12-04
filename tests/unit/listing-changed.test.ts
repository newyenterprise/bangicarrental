import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Host, Vehicle } from '@/lib/types';
import { fakeSupabase } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => null }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));

const { notifyListingChanged } = await import('@/lib/host/listings');
const { enqueueEmail } = await import('@/lib/email/outbox');

const vehicle = (listing_status: Vehicle['listing_status']) => ({ id: 'v1', model_id: 'm1', registration_no: 'WXY 1234', listing_status }) as Vehicle;
const host = { id: 'h1', display_name: 'Aina Cars', legal_name: 'Aina' } as Host;

beforeEach(() => {
  vi.mocked(enqueueEmail).mockReset();
  state.client = fakeSupabase((call) => (call.table === 'vehicle_models' ? { data: { name: 'Perodua Myvi' } } : {})).client;
});

describe('notifyListingChanged', () => {
  it('tells the admin what a host changed on a listed car, keyed once per car per hour', async () => {
    await notifyListingChanged({ vehicle: vehicle('listed'), host, by: 'host', changes: ['photos'], at: new Date('2031-01-05T03:20:00Z') });
    expect(vi.mocked(enqueueEmail)).toHaveBeenCalledWith({
      dedupeKey: 'listing_changed:v1:2031-01-05T03',
      to: 'admin',
      locale: 'ms',
      template: 'admin_listing_changed',
      data: { name: 'Aina Cars', car: 'Perodua Myvi · WXY 1234', vehicle_id: 'v1', changes: ['photos'] },
    });
  });

  it('also tells the admin about a paused car, which can be resumed without a review', async () => {
    await notifyListingChanged({ vehicle: vehicle('paused'), host, by: 'host', changes: ['description_ms'] });
    expect(vi.mocked(enqueueEmail)).toHaveBeenCalledTimes(1);
  });

  it('says nothing for an admin\'s change, a car that is not approved, or no change', async () => {
    await notifyListingChanged({ vehicle: vehicle('listed'), host, by: 'admin', changes: ['photos'] });
    for (const status of ['draft', 'pending_review', 'rejected', 'suspended'] as const) {
      await notifyListingChanged({ vehicle: vehicle(status), host, by: 'host', changes: ['photos'] });
    }
    await notifyListingChanged({ vehicle: vehicle('listed'), host, by: 'host', changes: [] });
    expect(vi.mocked(enqueueEmail)).not.toHaveBeenCalled();
  });
});
