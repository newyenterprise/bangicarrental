import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const cancelBooking = vi.hoisted(() => vi.fn());
const previewCancellation = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => null }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => ({ no_show_wait_minutes: 120 }) }));
vi.mock('@/lib/cancellation', () => ({ cancelBooking, previewCancellation }));

const { settleUnattended } = await import('@/lib/handover');

const BOOKING = '22222222-2222-4222-8222-222222222222';
const admin = { user: { id: 'admin-1', email: 'admin@example.test', role: 'admin' }, role: 'admin' } as const;
const host = { user: { id: 'user-1', email: 'host@example.test', role: 'renter' }, role: 'host' } as const;
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

const outcome = { hostEarningSen: 10800 };
const refunds = { totalSen: 55000 };
const shown = { refund: '55000', earning: '10800' };

function setup(over: Record<string, unknown> = {}) {
  const row = { id: BOOKING, host_id: 'host-1', vehicle_id: 'car-1', status: 'confirmed', payment_status: 'paid', rental_status: 'not_started', handover_refused_at: null, starts_at: minutesFromNow(-200), ...over };
  state.client = fakeSupabase((call) => {
    if (call.table === 'bookings' && call.op === 'select') return { data: row };
    if (call.table === 'hosts') return { data: { id: 'host-1' } };
    return {};
  }).client;
}

beforeEach(() => {
  vi.clearAllMocks();
  previewCancellation.mockResolvedValue({ ok: true, outcome, refunds });
  cancelBooking.mockResolvedValue({ ok: true, outcome, refunds, method: 'card', settled: true });
});

describe('settleUnattended: a no-show', () => {
  it('cancels as a no-show after the wait and audits who marked it', async () => {
    setup();
    const result = await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, host);
    expect(result.ok).toBe(true);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: BOOKING, by: 'no_show', actor: host.user }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'booking.no_show_marked', metadata: expect.objectContaining({ by: 'host', handover_refused: false }) }));
  });

  it('refuses before the wait has passed, saying from what time, and cancels nothing', async () => {
    setup({ starts_at: minutesFromNow(-119) });
    const result = await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, host);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error[1]).toMatch(/can only be marked a no-show after/);
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('refuses a booking that was picked up or is no longer confirmed', async () => {
    setup({ rental_status: 'picked_up' });
    expect((await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, admin)).ok).toBe(false);
    setup({ status: 'cancelled' });
    expect((await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, admin)).ok).toBe(false);
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('cancels nothing when the amounts shown are not what the cancellation would give now', async () => {
    setup();
    for (const wrong of [{ refund: '55001', earning: '10800' }, { refund: '55000', earning: '0' }, { refund: '', earning: '' }]) {
      const result = await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown: wrong }, host);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error[1]).toMatch(/amounts changed/);
    }
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('is refused to someone who does not own the car', async () => {
    setup();
    state.client = fakeSupabase((call) => {
      if (call.table === 'bookings') return { data: { id: BOOKING, host_id: 'host-1', status: 'confirmed', rental_status: 'not_started', handover_refused_at: null, starts_at: minutesFromNow(-200) } };
      return { data: null };
    }).client;
    const result = await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, host);
    expect(result.ok).toBe(false);
    expect(cancelBooking).not.toHaveBeenCalled();
  });
});

describe('settleUnattended: a refused handover', () => {
  it('waits for the admin when the host refused: the host may not mark a no-show', async () => {
    setup({ handover_refused_at: minutesFromNow(-10) });
    const result = await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, host);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error[1]).toMatch(/admin will decide/);
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('lets the admin treat it as a no-show at once, before the wait has passed', async () => {
    setup({ handover_refused_at: minutesFromNow(-10), starts_at: minutesFromNow(30) });
    expect((await settleUnattended({ bookingId: BOOKING, by: 'no_show', shown }, admin)).ok).toBe(true);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ by: 'no_show' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ handover_refused: true, by: 'admin' }) }));
  });

  it('lets the admin refund in full, but only on a refused handover', async () => {
    setup({ handover_refused_at: minutesFromNow(-10) });
    expect((await settleUnattended({ bookingId: BOOKING, by: 'admin_full', shown }, admin)).ok).toBe(true);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ by: 'admin_full' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'booking.refused_handover_refunded' }));

    vi.clearAllMocks();
    cancelBooking.mockResolvedValue({ ok: true, outcome, refunds, method: 'card', settled: true });
    setup();
    expect((await settleUnattended({ bookingId: BOOKING, by: 'admin_full', shown }, admin)).ok).toBe(false);
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('never lets a host refund in full', async () => {
    setup({ handover_refused_at: minutesFromNow(-10) });
    expect((await settleUnattended({ bookingId: BOOKING, by: 'admin_full', shown }, host)).ok).toBe(false);
    expect(cancelBooking).not.toHaveBeenCalled();
  });
});
