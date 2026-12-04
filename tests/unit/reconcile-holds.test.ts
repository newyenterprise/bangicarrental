import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeHandler } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/billplz', () => ({ billplzBaseUrl: () => 'https://billplz.test', createBill: vi.fn(), deleteBill: vi.fn(), getBill: vi.fn() }));

const { applyBillplzBill, reconcileExpiredHolds } = await import('@/lib/payments');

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

describe('a checkout that can no longer be paid', () => {
  const deleted = { id: 'bill_1', collection_id: 'c', paid: false, state: 'deleted' as const, amount: 100, paid_amount: 0, url: '' };
  function withBooking(approval: string, releasedIfDue: boolean) {
    const fake = fakeSupabase((call) => {
      if (call.table === 'payments' && call.op === 'select') return { data: { booking_id: 'b1' } };
      if (call.table === 'bookings') return { data: { approval_status: approval } };
      if (call.table === 'release_hold_if_due') return { data: releasedIfDue };
      return {};
    });
    state.client = fake.client;
    return fake;
  }

  it('releases an instant hold at once, as before', async () => {
    const fake = withBooking('not_required', false);
    expect(await applyBillplzBill(deleted)).toBe('expired');
    expect(fake.calls.filter((c) => c.op === 'rpc').map((c) => c.table)).toEqual(['release_booking_hold']);
  });

  it('keeps an accepted request held until its payment window closes, and stops offering the ended checkout', async () => {
    const fake = withBooking('accepted', false);
    expect(await applyBillplzBill(deleted)).toBe('expired');
    expect(fake.calls.filter((c) => c.op === 'rpc').map((c) => c.table)).toEqual(['release_hold_if_due']);
    const marked = fake.calls.find((c) => c.table === 'payments' && c.op === 'update');
    expect(marked?.payload).toEqual({ status: 'expired' });
  });

  it('releases an accepted request whose payment window has closed', async () => {
    const fake = withBooking('accepted', true);
    expect(await applyBillplzBill(deleted)).toBe('expired');
    expect(fake.calls.filter((c) => c.op === 'rpc').map((c) => c.table)).toEqual(['release_hold_if_due']);
    expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'update')).toBe(false);
  });
});
