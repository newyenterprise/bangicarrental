import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
  getSessionUser: async () => null,
}));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));

const { cashPaymentAction } = await import('@/app/admin/bookings/[id]/actions');

const BOOKING = '33333333-3333-4333-8333-333333333333';
function form(amount = '350') {
  const f = new FormData();
  f.set('booking_id', BOOKING);
  f.set('amount', amount);
  f.set('note', 'Paid at the counter');
  return f;
}
function answerWith(source: string, answer: (call: FakeCall) => FakeResult | undefined = () => undefined) {
  const fake = fakeSupabase((call) => {
    const special = answer(call);
    if (special) return special;
    if (call.table === 'bookings' && call.op === 'select') return { data: { source } };
    if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: BOOKING }] };
    return {};
  });
  state.client = fake.client;
  return fake;
}
const writes = (calls: FakeCall[]) => calls.filter((c) => c.op !== 'select');

beforeEach(() => vi.clearAllMocks());

describe('cashPaymentAction', () => {
  it('records a cash payment for a confirmed, unpaid booking added by hand', async () => {
    const fake = answerWith('manual');
    const result = await cashPaymentAction({}, form());
    expect(result.ok?.[1]).toBe('Cash payment of RM350 recorded.');
    const update = fake.calls.find((c) => c.table === 'bookings' && c.op === 'update');
    expect(update?.payload).toMatchObject({ payment_status: 'paid' });
    for (const [column, value] of [['source', 'manual'], ['status', 'confirmed'], ['payment_status', 'unpaid']]) {
      expect(update && hasFilter(update, 'eq', column, value), column).toBe(true);
    }
    expect(fake.calls.find((c) => c.table === 'payments')?.payload).toMatchObject({ booking_id: BOOKING, provider: 'manual', amount_sen: 35000, status: 'succeeded' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment.recorded_offline', bookingId: BOOKING, metadata: { amount_sen: 35000 } }));
  });

  it('refuses a booking made through the site and changes nothing', async () => {
    const fake = answerWith('online');
    const result = await cashPaymentAction({}, form());
    expect(result.error?.[1]).toMatch(/added by hand/);
    expect(writes(fake.calls)).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
  });

  it('does nothing more when the booking is no longer confirmed and unpaid', async () => {
    const fake = answerWith('manual', (call) => (call.table === 'bookings' && call.op === 'update' ? { data: [] } : undefined));
    expect((await cashPaymentAction({}, form())).warn).toBeDefined();
    expect(fake.calls.some((c) => c.table === 'payments')).toBe(false);
  });

  it('puts the booking back to unpaid when the payment record cannot be saved', async () => {
    const fake = answerWith('manual', (call) => (call.table === 'payments' ? { error: { message: 'insert failed' } } : undefined));
    expect((await cashPaymentAction({}, form())).error).toBeDefined();
    const updates = fake.calls.filter((c) => c.table === 'bookings' && c.op === 'update');
    expect(updates.at(-1)?.payload).toMatchObject({ payment_status: 'unpaid', paid_at: null });
    expect(audit).not.toHaveBeenCalled();
  });
});
