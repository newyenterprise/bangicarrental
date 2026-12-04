import { beforeEach, describe, expect, it, vi } from 'vitest';

const getOwnedBooking = vi.hoisted(() => vi.fn());
const previewCancellation = vi.hoisted(() => vi.fn());
const cancelBooking = vi.hoisted(() => vi.fn());
const redirect = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  }),
);
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('@/lib/renter/data', () => ({ getOwnedBooking, UUID: /./ }));
vi.mock('@/lib/cancellation', () => ({ previewCancellation, cancelBooking }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));

const { cancelOwnBookingAction } = await import('@/app/(site)/bookings/[id]/actions');
const { renterMayCancel } = await import('@/lib/cancellation-rules');

const MODERATE = { preset: 'moderate', tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 };
const user = { id: 'u-renter', email: 'renter@example.test', role: 'renter' as const };
const BOOKING = '33333333-3333-4333-8333-333333333333';
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  f.set('booking_id', BOOKING);
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

beforeEach(() => {
  vi.clearAllMocks();
  getOwnedBooking.mockResolvedValue({ user, booking: { id: BOOKING, status: 'confirmed', rental_status: 'not_started', cancellation_policy: MODERATE } });
  previewCancellation.mockResolvedValue({ ok: true, refunds: { rentalSen: 12000, serviceFeeSen: 0, depositSen: 30000, totalSen: 42000 } });
  cancelBooking.mockResolvedValue({ ok: true });
});

describe('a renter cancelling their own booking', () => {
  it('cancels as the renter once they confirm the refund they were shown, then goes to the booking', async () => {
    await expect(cancelOwnBookingAction({}, form({ shown_total: '42000', reason: ' Plans changed ' }))).rejects.toThrow(`NEXT_REDIRECT /bookings/${BOOKING}?cancelled=1`);
    expect(previewCancellation).toHaveBeenCalledWith(BOOKING, 'renter');
    expect(cancelBooking).toHaveBeenCalledWith({ bookingId: BOOKING, by: 'renter', reason: 'Plans changed', actor: user });
  });

  it('gives a reason of its own when the renter gave none', async () => {
    await expect(cancelOwnBookingAction({}, form({ shown_total: '42000', reason: '  ' }))).rejects.toThrow('NEXT_REDIRECT');
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Dibatalkan oleh penyewa / Cancelled by the renter' }));
  });

  it('cancels nothing, and draws the page again, when the refund is no longer what the renter was shown', async () => {
    expect(await cancelOwnBookingAction({}, form({ shown_total: '56000' }))).toEqual({ error: 'errChanged' });
    expect(await cancelOwnBookingAction({}, form({}))).toEqual({ error: 'errChanged' });
    expect(cancelBooking).not.toHaveBeenCalled();
    expect(revalidatePath).toHaveBeenCalledWith(`/bookings/${BOOKING}`);
  });

  it('refuses a booking that is not theirs, or that is not signed in', async () => {
    getOwnedBooking.mockResolvedValue(null);
    expect(await cancelOwnBookingAction({}, form({ shown_total: '42000' }))).toEqual({ error: 'errClosed' });
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it.each([
    ['pending_payment', 'not_started'],
    ['confirmed', 'picked_up'],
    ['confirmed', 'returned'],
    ['cancelled', 'not_started'],
  ])('refuses a booking that is %s with the car %s', async (status, rental) => {
    getOwnedBooking.mockResolvedValue({ user, booking: { id: BOOKING, status, rental_status: rental, cancellation_policy: MODERATE } });
    expect(await cancelOwnBookingAction({}, form({ shown_total: '42000' }))).toEqual({ error: 'errClosed' });
    expect(previewCancellation).not.toHaveBeenCalled();
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('refuses a booking made before the cancellation rules (no rule of its own), without working out or cancelling anything', async () => {
    getOwnedBooking.mockResolvedValue({ user, booking: { id: BOOKING, status: 'confirmed', rental_status: 'not_started', cancellation_policy: null } });
    expect(await cancelOwnBookingAction({}, form({ shown_total: '42000' }))).toEqual({ error: 'errClosed' });
    expect(previewCancellation).not.toHaveBeenCalled();
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('says it is closed when another cancellation got there first, and generic when it failed', async () => {
    cancelBooking.mockResolvedValueOnce({ ok: false, code: 'not_cancellable' });
    expect(await cancelOwnBookingAction({}, form({ shown_total: '42000' }))).toEqual({ error: 'errClosed' });
    cancelBooking.mockResolvedValueOnce({ ok: false, code: 'failed' });
    expect(await cancelOwnBookingAction({}, form({ shown_total: '42000' }))).toEqual({ error: 'generic' });
    previewCancellation.mockResolvedValueOnce({ ok: false, code: 'failed' });
    expect(await cancelOwnBookingAction({}, form({ shown_total: '42000' }))).toEqual({ error: 'generic' });
  });
});

describe('renterMayCancel, which also decides whether the booking page shows the cancel section', () => {
  it('lets the renter cancel a confirmed booking made under the cancellation rules, before pickup', () => {
    expect(renterMayCancel({ status: 'confirmed', rental_status: 'not_started', cancellation_policy: MODERATE })).toBe(true);
  });

  it('gives a booking made before the rules no self-cancel: its policy is empty', () => {
    expect(renterMayCancel({ status: 'confirmed', rental_status: 'not_started', cancellation_policy: null })).toBe(false);
    expect(renterMayCancel({ status: 'confirmed', rental_status: 'not_started', cancellation_policy: undefined })).toBe(false);
  });

  it('gives no self-cancel once the booking is picked up, cancelled or not confirmed', () => {
    for (const [status, rental] of [['confirmed', 'picked_up'], ['cancelled', 'not_started'], ['pending_payment', 'not_started']]) {
      expect(renterMayCancel({ status, rental_status: rental, cancellation_policy: MODERATE })).toBe(false);
    }
  });
});
