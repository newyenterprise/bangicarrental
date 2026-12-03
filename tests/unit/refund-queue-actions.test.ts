import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, admin: true }));
const audit = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => {
    if (!state.admin) throw new Error('FORBIDDEN');
    return { id: 'admin-1', email: 'admin@example.test', role: 'admin' };
  },
}));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/payments', () => ({ notifyRefund: vi.fn() }));

const { cancelRefundAction } = await import('@/app/admin/refunds/actions');

const REFUND = '55555555-5555-4555-8555-555555555555';
const BOOKING = '33333333-3333-4333-8333-333333333333';
function form(reason: string) {
  const f = new FormData();
  f.set('refund_id', REFUND);
  f.set('reason', reason);
  return f;
}
function answer(result: FakeResult) {
  const fake = fakeSupabase((call: FakeCall): FakeResult => {
    if (call.op === 'rpc' && call.table === 'cancel_manual_refund') return result;
    if (call.table === 'refunds' && call.op === 'select') return { data: { id: REFUND, booking_id: BOOKING, purpose: 'deposit', amount_sen: 50000 } };
    return {};
  });
  state.client = fake.client;
  return fake;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.admin = true;
});

describe('cancelling a refund waiting for a bank transfer', () => {
  it('checks the admin before anything else', async () => {
    state.admin = false;
    const fake = answer({ data: 'cancelled' });
    const result = await cancelRefundAction({}, form('Wrong amount typed'));
    expect(result.error?.[1]).toBe('You are not allowed to do this.');
    expect(fake.calls).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
  });

  it('needs a reason', async () => {
    const fake = answer({ data: 'cancelled' });
    const result = await cancelRefundAction({}, form(' x '));
    expect(result.error?.[1]).toMatch(/reason/);
    expect(fake.calls).toEqual([]);
  });

  it('cancels it in the database with the reason, audits it and refreshes the queue, the booking and the renter page', async () => {
    const fake = answer({ data: 'cancelled' });
    const result = await cancelRefundAction({}, form('Wrong amount typed'));
    expect(fake.calls.find((c) => c.op === 'rpc')).toMatchObject({
      table: 'cancel_manual_refund',
      payload: { p_refund_id: REFUND, p_reason: 'Wrong amount typed', p_actor: 'admin-1' },
    });
    expect(result.ok?.[1]).toMatch(/cancelled/);
    expect(result.ok?.[0]).toMatch(/dibatalkan/);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'refund.cancel_recorded', bookingId: BOOKING, entityType: 'refund', entityId: REFUND, metadata: { amount_sen: 50000, purpose: 'deposit' } }),
    );
    for (const path of ['/admin/refunds', '/admin', `/admin/bookings/${BOOKING}`, `/bookings/${BOOKING}`]) expect(revalidatePath).toHaveBeenCalledWith(path);
  });

  it('changes nothing the second time', async () => {
    answer({ data: 'duplicate' });
    const result = await cancelRefundAction({}, form('Wrong amount typed'));
    expect(result.warn?.[1]).toMatch(/already cancelled/);
    expect(audit).not.toHaveBeenCalled();
  });

  it('explains a refusal from the database', async () => {
    answer({ error: { message: 'NOT_PENDING' } });
    const result = await cancelRefundAction({}, form('Wrong amount typed'));
    expect(result.error?.[1]).toBe('This refund is no longer waiting.');
    expect(audit).not.toHaveBeenCalled();
  });
});
