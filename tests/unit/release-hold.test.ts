import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, admin: true }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => {
    if (!state.admin) throw new Error('FORBIDDEN');
    return { id: 'admin-1', email: 'admin@example.test', role: 'admin' };
  },
  getSessionUser: async () => null,
}));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/cancellation', () => ({ cancelBooking: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/admin/data', () => ({ loadBooking: async () => null, findConflicts: async () => [], describeConflicts: () => ['', ''] }));

const { releaseHoldAction } = await import('@/app/admin/bookings/[id]/actions');
const { holdReleasable } = await import('@/lib/booking-state');

const BOOKING = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2031-03-08T04:00:00Z');
const hoursFromNow = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
const later = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

const instant = { status: 'pending_payment', approval_status: 'not_required', payment_status: 'needs_attention', host_respond_by: null, pay_by: null, hold_expires_at: null as string | null };

function world(booking: Record<string, unknown> | null, rpc: FakeResult = { data: true }) {
  const fake = fakeSupabase((call) => {
    if (call.table === 'bookings' && call.op === 'select') return { data: booking };
    if (call.op === 'rpc') return rpc;
    return {};
  });
  state.client = fake.client;
  return fake;
}
const form = () => {
  const f = new FormData();
  f.set('booking_id', BOOKING);
  return f;
};

beforeEach(() => {
  vi.clearAllMocks();
  state.admin = true;
});

describe('holdReleasable', () => {
  const releasable = (booking: Record<string, unknown>, now: Date) => holdReleasable(booking as unknown as Parameters<typeof holdReleasable>[0], now);

  it('is true for a booking stuck pending payment: a payment that needs attention, one stuck processing, a checkout never closed', () => {
    expect(releasable(instant, NOW)).toBe(true);
    expect(releasable({ ...instant, payment_status: 'processing' }, NOW)).toBe(true);
    expect(releasable({ ...instant, payment_status: 'unpaid' }, NOW)).toBe(true);
  });

  it('is false for a request still within its window: the host may answer, or the renter may pay', () => {
    expect(releasable({ ...instant, approval_status: 'pending', host_respond_by: hoursFromNow(2) }, NOW)).toBe(false);
    expect(releasable({ ...instant, approval_status: 'accepted', pay_by: hoursFromNow(2) }, NOW)).toBe(false);
    expect(releasable({ ...instant, approval_status: 'accepted', payment_status: 'processing', pay_by: hoursFromNow(2) }, NOW)).toBe(false);
  });

  it('is true for a request whose window is over and that still holds the car', () => {
    expect(releasable({ ...instant, approval_status: 'pending', host_respond_by: hoursFromNow(-1) }, NOW)).toBe(true);
    expect(releasable({ ...instant, approval_status: 'accepted', payment_status: 'processing', pay_by: hoursFromNow(-1) }, NOW)).toBe(true);
    expect(releasable({ ...instant, approval_status: 'declined' }, NOW)).toBe(true);
  });

  it('is false while the hold’s own time has not run out, as for a fresh checkout the renter may be paying', () => {
    expect(releasable({ ...instant, payment_status: 'unpaid', hold_expires_at: hoursFromNow(0.25) }, NOW)).toBe(false);
    expect(releasable({ ...instant, hold_expires_at: hoursFromNow(0.25) }, NOW)).toBe(false);
    expect(releasable({ ...instant, payment_status: 'unpaid', hold_expires_at: hoursFromNow(-0.25) }, NOW)).toBe(true);
    expect(releasable({ ...instant, payment_status: 'unpaid', hold_expires_at: null }, NOW)).toBe(true);
  });

  it('is false for a booking that is not pending payment', () => {
    for (const status of ['confirmed', 'cancelled', 'expired']) expect(releasable({ ...instant, status }, NOW)).toBe(false);
  });
});

describe('releasing a hold by hand', () => {
  it('releases a stuck booking through release_booking_hold, audits it with the admin, and moves no money', async () => {
    const fake = world(instant);
    const result = await releaseHoldAction({}, form());
    expect(result.ok?.[1]).toMatch(/Hold released/);
    expect(result.ok?.[0]).toMatch(/Tempahan sementara dilepaskan/);
    expect(fake.calls.filter((c) => c.op === 'rpc')).toEqual([
      expect.objectContaining({ table: 'release_booking_hold', payload: { p_booking_id: BOOKING, p_payment_status: 'expired' } }),
    ]);
    // Nothing but the read and the release: no refund, payment or ledger write.
    expect(fake.calls.filter((c) => c.op !== 'select' && c.op !== 'rpc')).toEqual([]);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({ id: 'admin-1' }),
        action: 'booking.hold_released_by_admin',
        bookingId: BOOKING,
        metadata: { payment_status: 'needs_attention', approval_status: 'not_required' },
      }),
    );
  });

  it('releases a request whose payment window has closed', async () => {
    const fake = world({ ...instant, approval_status: 'accepted', payment_status: 'processing', pay_by: later(-1) });
    expect((await releaseHoldAction({}, form())).ok).toBeDefined();
    expect(fake.calls.some((c) => c.table === 'release_booking_hold')).toBe(true);
  });

  it('refuses a request still within its window, and releases nothing', async () => {
    for (const booking of [
      { ...instant, approval_status: 'pending', payment_status: 'unpaid', host_respond_by: later(3) },
      { ...instant, approval_status: 'accepted', payment_status: 'unpaid', pay_by: later(3) },
    ]) {
      const fake = world(booking);
      const result = await releaseHoldAction({}, form());
      expect(result.error?.[1]).toMatch(/still within its window/);
      expect(fake.calls.some((c) => c.op === 'rpc')).toBe(false);
    }
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a fresh checkout whose hold has not run out, and releases nothing', async () => {
    const fake = world({ ...instant, payment_status: 'unpaid', hold_expires_at: later(0.25) });
    expect((await releaseHoldAction({}, form())).error?.[1]).toMatch(/still within its window/);
    expect(fake.calls.some((c) => c.op === 'rpc')).toBe(false);
    expect(audit).not.toHaveBeenCalled();
  });

  it('changes nothing for a booking no longer pending payment, or one that something else settled first', async () => {
    const confirmed = world({ ...instant, status: 'confirmed', payment_status: 'paid' });
    expect((await releaseHoldAction({}, form())).warn?.[1]).toMatch(/no longer waiting for payment/);
    expect(confirmed.calls.some((c) => c.op === 'rpc')).toBe(false);
    // release_booking_hold returns false when the booking stopped being pending payment meanwhile.
    world(instant, { data: false });
    expect((await releaseHoldAction({}, form())).warn?.[1]).toMatch(/no longer waiting for payment/);
    expect(audit).not.toHaveBeenCalled();
  });

  it('reports a failed release, without an audit entry', async () => {
    world(instant, { error: { code: 'XX000', message: 'boom' } });
    expect((await releaseHoldAction({}, form())).error).toBeDefined();
    expect(audit).not.toHaveBeenCalled();
  });

  it('is for admins only, and needs a booking', async () => {
    state.admin = false;
    const fake = world(instant);
    expect((await releaseHoldAction({}, form())).error?.[1]).toMatch(/not allowed/);
    expect(fake.calls).toEqual([]);
    state.admin = true;
    world(null);
    expect((await releaseHoldAction({}, form())).error).toBeDefined();
    const bad = new FormData();
    bad.set('booking_id', 'not-a-uuid');
    expect((await releaseHoldAction({}, bad)).error).toBeDefined();
  });
});
