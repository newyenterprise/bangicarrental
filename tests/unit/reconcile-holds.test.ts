import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeHandler } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/billplz', () => ({ billplzBaseUrl: () => 'https://billplz.test', createBill: vi.fn(), deleteBill: vi.fn(), getBill: vi.fn() }));

const { reconcileExpiredHolds } = await import('@/lib/payments');

function withHolds(released: Record<string, boolean>) {
  const handler: FakeHandler = (call) => {
    if (call.table === 'occupancy') return { data: Object.keys(released).map((booking_id) => ({ booking_id })) };
    if (call.table === 'payments') return { data: null };
    if (call.op === 'rpc' && call.table === 'release_hold_if_due') return { data: released[(call.payload as { p_booking_id: string }).p_booking_id] };
    return {};
  };
  const fake = fakeSupabase(handler);
  state.client = fake.client;
  return fake;
}

beforeEach(() => vi.clearAllMocks());

describe('releasing expired holds that never had a checkout', () => {
  it('releases each only if it is still due, and counts only those released', async () => {
    // b2's hold was extended after the listing (its host accepted the request): the database keeps it.
    const fake = withHolds({ b1: true, b2: false });
    expect(await reconcileExpiredHolds()).toEqual({ checked: 2, released: 1, paid: 0, processing: 0 });
    const rpcs = fake.calls.filter((c) => c.op === 'rpc');
    expect(rpcs.map((c) => [c.table, c.payload])).toEqual([
      ['release_hold_if_due', { p_booking_id: 'b1', p_payment_status: 'expired' }],
      ['release_hold_if_due', { p_booking_id: 'b2', p_payment_status: 'expired' }],
    ]);
    expect(fake.calls.some((c) => c.table === 'release_booking_hold')).toBe(false);
  });
});
