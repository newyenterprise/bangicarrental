import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingState } from '@/lib/booking-state';
import { fakeSupabase, hasFilter } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const cancelBooking = vi.hoisted(() => vi.fn());
const enqueueEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/cancellation', () => ({ cancelBooking }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => ({ verification_deadline_hours: 24 }) }));

const { canMarkNoShow, cancelForExpiredPapers, deadlineAppliesToRenter, enforceVerificationDeadlines, noShowFrom, renterOwes, verificationDeadline } = await import('@/lib/deadlines');

const startsAt = new Date('2031-03-10T02:00:00Z');
const minutesAfter = (m: number) => new Date(startsAt.getTime() + m * 60_000);
const open = { status: 'confirmed', rental_status: 'not_started', starts_at: startsAt.toISOString() } as const;

describe('noShowFrom', () => {
  it('is the pickup time plus the wait', () => {
    expect(noShowFrom(startsAt, 120).toISOString()).toBe('2031-03-10T04:00:00.000Z');
    expect(noShowFrom(startsAt, 0).getTime()).toBe(startsAt.getTime());
  });
});

describe('canMarkNoShow', () => {
  it('is false 119 minutes after pickup and true at 120 with a 120-minute wait', () => {
    expect(canMarkNoShow(open, minutesAfter(119), 120)).toBe(false);
    expect(canMarkNoShow(open, new Date(minutesAfter(120).getTime() - 1), 120)).toBe(false);
    expect(canMarkNoShow(open, minutesAfter(120), 120)).toBe(true);
    expect(canMarkNoShow(open, minutesAfter(600), 120)).toBe(true);
  });

  it('is false before the pickup time, and a wait of zero opens at the pickup time', () => {
    expect(canMarkNoShow(open, minutesAfter(-1), 0)).toBe(false);
    expect(canMarkNoShow(open, minutesAfter(0), 0)).toBe(true);
  });

  it('is false for a booking that was picked up, cancelled, expired or is not confirmed', () => {
    const late = minutesAfter(300);
    expect(canMarkNoShow({ ...open, rental_status: 'picked_up' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, rental_status: 'returned' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, status: 'cancelled' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, status: 'expired' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, status: 'pending_payment' }, late, 120)).toBe(false);
  });

  it('is false for a pickup time that cannot be read', () => {
    expect(canMarkNoShow({ ...open, starts_at: 'not a date' }, minutesAfter(300), 120)).toBe(false);
  });
});

describe('verificationDeadline', () => {
  const hoursBeforePickup = (h: number) => new Date(startsAt.getTime() - h * 3_600_000);

  it('is the setting’s hours before pickup when the booking was paid well before it', () => {
    expect(verificationDeadline(startsAt, hoursBeforePickup(100), 24).toISOString()).toBe('2031-03-09T02:00:00.000Z');
    expect(verificationDeadline(startsAt, hoursBeforePickup(100), 0).getTime()).toBe(startsAt.getTime());
  });

  it('gives a booking paid 2 hours before the normal deadline 3 hours from the payment', () => {
    const paidAt = hoursBeforePickup(26);
    const deadline = verificationDeadline(startsAt, paidAt, 24);
    expect(deadline.getTime()).toBe(paidAt.getTime() + 3 * 3_600_000);
    expect(deadline.toISOString()).toBe('2031-03-09T03:00:00.000Z');
  });

  it('keeps the normal deadline when it is exactly 3 hours after payment, and when payment is later than that', () => {
    expect(verificationDeadline(startsAt, hoursBeforePickup(27), 24).toISOString()).toBe('2031-03-09T02:00:00.000Z');
    // Paid 1 hour before pickup: 3 hours from payment is two hours after the pickup time.
    expect(verificationDeadline(startsAt, hoursBeforePickup(1), 24).toISOString()).toBe('2031-03-10T04:00:00.000Z');
  });
});

describe('verificationDeadline after a move', () => {
  const hoursBeforePickup = (h: number) => new Date(startsAt.getTime() - h * 3_600_000);

  it('gives a booking moved 1 hour ago with a pickup in 14 hours 3 hours from the move, not a deadline already past', () => {
    const now = hoursBeforePickup(14);
    const movedAt = new Date(now.getTime() - 3_600_000);
    const deadline = verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24, movedAt);
    expect(deadline.getTime()).toBe(movedAt.getTime() + 3 * 3_600_000);
    expect(deadline.getTime()).toBeGreaterThan(now.getTime());
    // Without the move the same booking would be 10 hours past its deadline.
    expect(verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24).getTime()).toBeLessThan(now.getTime());
  });

  it('keeps the normal deadline when it is later than 3 hours after the move, and ignores a move that came before the payment', () => {
    expect(verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24, hoursBeforePickup(100)).toISOString()).toBe('2031-03-09T02:00:00.000Z');
    const paidAt = hoursBeforePickup(26);
    expect(verificationDeadline(startsAt, paidAt, 24, hoursBeforePickup(60)).getTime()).toBe(paidAt.getTime() + 3 * 3_600_000);
    expect(verificationDeadline(startsAt, paidAt, 24, null).getTime()).toBe(paidAt.getTime() + 3 * 3_600_000);
  });
});

describe('deadlineAppliesToRenter', () => {
  it('is true when the renter owes something and the payment is in order', () => {
    expect(deadlineAppliesToRenter({ next: 'details' }, [{ status: 'draft' }])).toBe(true);
    expect(deadlineAppliesToRenter({ next: 'sign' }, [{ status: 'approved' }])).toBe(true);
    expect(deadlineAppliesToRenter({ next: 'correct' }, [{ status: 'correction_requested' }])).toBe(true);
  });

  it('is false when the payment needs attention, even with a draft driver', () => {
    expect(renterOwes({ next: 'payment_attention' }, [{ status: 'draft' }])).toBe(true);
    expect(deadlineAppliesToRenter({ next: 'payment_attention' }, [{ status: 'draft' }])).toBe(false);
  });

  it('is false when nothing is the renter’s to do', () => {
    expect(deadlineAppliesToRenter({ next: 'review' }, [{ status: 'submitted' }])).toBe(false);
    expect(deadlineAppliesToRenter({ next: 'ready' }, [{ status: 'approved' }])).toBe(false);
  });
});

describe('renterOwes', () => {
  const at = (next: BookingState['next']) => ({ next });

  it('is true when a driver is a draft or was sent back for a correction', () => {
    expect(renterOwes(at('details'), [{ status: 'draft' }])).toBe(true);
    expect(renterOwes(at('upload'), [{ status: 'approved' }, { status: 'draft' }])).toBe(true);
    expect(renterOwes(at('correct'), [{ status: 'correction_requested' }])).toBe(true);
  });

  it('is true when the agreement waits for the renter’s signature', () => {
    expect(renterOwes(at('sign'), [{ status: 'approved' }])).toBe(true);
  });

  it('is false while the next step is the admin’s or nothing is left', () => {
    expect(renterOwes(at('review'), [{ status: 'submitted' }])).toBe(false);
    expect(renterOwes(at('agreement_pending'), [{ status: 'approved' }])).toBe(false);
    expect(renterOwes(at('payment_attention'), [{ status: 'approved' }])).toBe(false);
    expect(renterOwes(at('ready'), [{ status: 'approved' }])).toBe(false);
  });
});

// --- The scheduled steps, against the fake client ---------------------------------------------------------------

const NOW = new Date('2031-03-08T04:00:00Z');
const hoursFromNow = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();

const driverRow = (over: Record<string, unknown> = {}) => ({
  id: 'd', owner_id: 'u', is_self: false, full_name: 'Aina', id_type: 'mykad', id_number: '900101-10-1234', date_of_birth: '1990-01-01', phone: '012', address: 'x',
  licence_number: 'L1', licence_expiry: '2035-01-01', status: 'approved', correction_reason: null, submitted_at: null, reviewed_at: null, created_at: '2031-01-01T00:00:00Z', updated_at: '2031-01-01T00:00:00Z',
  ...over,
});

/** A confirmed, paid booking whose pickup is `pickupInHours` from now, paid a week before. */
const bookingRow = (id: string, pickupInHours: number) => ({
  id, status: 'confirmed', payment_status: 'paid', rental_status: 'not_started', source: 'online',
  starts_at: hoursFromNow(pickupInHours), ends_at: hoursFromNow(pickupInHours + 48), paid_at: hoursFromNow(-24 * 7), created_at: hoursFromNow(-24 * 7),
  customer_email: `${id}@example.test`, locale: 'en',
});

type World = { bookings: ReturnType<typeof bookingRow>[]; drivers: Record<string, ReturnType<typeof driverRow>>; signed?: string[]; pending?: string[]; queued?: string[]; moved?: Record<string, string> };

/**
 * With `filtered` the fake answers the bookings query as the database would for the equals and in filters, so a test can see
 * which bookings the function asks for; without it every booking comes back, to test what the function does with one.
 */
function deadlineWorld(world: World, filtered = false) {
  const fake = fakeSupabase((call) => {
    if (call.table === 'bookings') {
      const wanted = world.bookings.filter((b) => !filtered || call.filters.every(([kind, column, value]) => (kind === 'eq' ? (b as Record<string, unknown>)[column] === value : kind === 'in' ? (value as unknown[]).includes((b as Record<string, unknown>)[column]) : true)));
      return { data: wanted };
    }
    if (call.table === 'booking_drivers') {
      return { data: world.bookings.filter((b) => world.drivers[b.id]).map((b, i) => ({ booking_id: b.id, is_primary: true, created_at: `2031-01-01T00:00:0${i}Z`, drivers: world.drivers[b.id] })) };
    }
    if (call.table === 'agreements') {
      return { data: [...(world.signed ?? []).map((id) => ({ booking_id: id, status: 'signed' })), ...(world.pending ?? []).map((id) => ({ booking_id: id, status: 'pending_signature' }))] };
    }
    if (call.table === 'documents') return { data: Object.values(world.drivers).flatMap((d) => (['identity', 'licence'] as const).map((kind) => ({ id: `${d.id}-${kind}`, driver_id: d.id, kind, status: 'active' }))) };
    if (call.table === 'email_outbox') return { data: (world.queued ?? []).map((dedupe_key) => ({ dedupe_key })) };
    // The latest 'booking.moved' entry of each booking, newest first.
    if (call.table === 'audit_log') return { data: Object.entries(world.moved ?? {}).map(([booking_id, created_at]) => ({ booking_id, created_at })) };
    return {};
  });
  state.client = fake.client;
  return fake;
}

beforeEach(() => {
  vi.clearAllMocks();
  cancelBooking.mockResolvedValue({ ok: true });
});

describe('enforceVerificationDeadlines', () => {
  // Each booking is on a different branch. Pickups are 30 hours away or less, so with a 24-hour setting a deadline is at most 6 hours from now.
  const world = (): World => ({
    bookings: [
      bookingRow('owes', 24), //          deadline now: the renter has not finished
      bookingRow('waiting', 24), //       deadline now: everything is in, the admin has to review
      bookingRow('remind', 34), //        deadline in 10 hours: a day or less, the renter still owes
      bookingRow('early', 60), //         deadline in 36 hours: not yet
      bookingRow('ready', 24), //         deadline now, but ready for pickup
    ],
    drivers: {
      owes: driverRow({ id: 'd-owes', status: 'draft', licence_number: '' }),
      waiting: driverRow({ id: 'd-waiting', status: 'submitted' }),
      remind: driverRow({ id: 'd-remind', status: 'correction_requested' }),
      early: driverRow({ id: 'd-early', status: 'draft', licence_number: '' }),
      ready: driverRow({ id: 'd-ready', status: 'approved' }),
    },
    signed: ['ready'],
  });
  const ids = (calls: unknown[][]) => calls.map(([arg]) => (arg as { dedupeKey?: string; bookingId?: string }).dedupeKey ?? (arg as { bookingId?: string }).bookingId);

  it('cancels the booking whose renter still owes, flags the one waiting on the admin, reminds the one close to its deadline, and leaves the rest', async () => {
    deadlineWorld(world());
    const result = await enforceVerificationDeadlines(NOW);
    expect(result).toEqual({ cancelled: 1, alerted: 1, reminded: 1 });
    expect(cancelBooking).toHaveBeenCalledTimes(1);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'owes', by: 'deadline', actor: null }));
    expect(enqueueEmail).toHaveBeenCalledTimes(2);
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: `admin_verification_overdue:waiting:${hoursFromNow(0)}`, to: 'admin', template: 'admin_verification_overdue', bookingId: 'waiting' }));
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: `verification_reminder:remind:${hoursFromNow(10)}`, to: 'remind@example.test', locale: 'en', template: 'verification_reminder', bookingId: 'remind' }),
    );
    expect(ids(enqueueEmail.mock.calls).join()).not.toContain('verification_reminder:early');
  });

  it('looks only at confirmed bookings not yet picked up, oldest pickup first, at most 50', async () => {
    const fake = deadlineWorld(world());
    await enforceVerificationDeadlines(NOW);
    const read = fake.calls.find((c) => c.table === 'bookings')!;
    expect(hasFilter(read, 'eq', 'status', 'confirmed')).toBe(true);
    expect(hasFilter(read, 'eq', 'rental_status', 'not_started')).toBe(true);
    expect(hasFilter(read, 'order', 'starts_at', 'asc')).toBe(true);
  });

  it('asks only for bookings paid online: made online, and paid or partly refunded, before the limit of 50', async () => {
    const fake = deadlineWorld(world());
    await enforceVerificationDeadlines(NOW);
    const read = fake.calls.find((c) => c.table === 'bookings')!;
    expect(hasFilter(read, 'eq', 'source', 'online')).toBe(true);
    expect(read.filters.some(([kind, column, value]) => kind === 'in' && column === 'payment_status' && JSON.stringify(value) === '["paid","partially_refunded"]')).toBe(true);
  });

  it('leaves a booking the admin made by hand, and one that was not paid, alone, even with a draft driver past the deadline', async () => {
    const draft = (id: string) => driverRow({ id: 'd-' + id, status: 'draft', licence_number: '' });
    const bookings = [
      { ...bookingRow('manual', 24), source: 'manual', payment_status: 'unpaid' },
      { ...bookingRow('manual-paid', 24), source: 'manual' },
      { ...bookingRow('unpaid', 24), payment_status: 'unpaid' },
      { ...bookingRow('refunded', 24), payment_status: 'refunded' },
    ];
    deadlineWorld({ bookings, drivers: Object.fromEntries(bookings.map((b) => [b.id, draft(b.id)])) }, true);
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
    expect(cancelBooking).not.toHaveBeenCalled();
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('still acts on an online booking that was partly refunded', async () => {
    deadlineWorld({ bookings: [{ ...bookingRow('partly', 24), payment_status: 'partially_refunded' }], drivers: { partly: driverRow({ id: 'd-partly', status: 'draft', licence_number: '' }) } }, true);
    expect((await enforceVerificationDeadlines(NOW)).cancelled).toBe(1);
  });

  it('flags a booking with a payment problem to the admin at the deadline, never cancels or reminds it, even with a draft driver', async () => {
    const problem = (id: string, pickupInHours: number) => ({ ...bookingRow(id, pickupInHours), payment_status: 'needs_attention' });
    deadlineWorld({
      bookings: [problem('past', 24), problem('soon', 34)],
      drivers: { past: driverRow({ id: 'd-past', status: 'draft', licence_number: '' }), soon: driverRow({ id: 'd-soon', status: 'draft', licence_number: '' }) },
    });
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 1, reminded: 0 });
    expect(cancelBooking).not.toHaveBeenCalled();
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: `admin_verification_overdue:past:${hoursFromNow(0)}`, to: 'admin', template: 'admin_verification_overdue' }));
  });

  it('queues the alert and the reminder once: a booking already alerted or reminded gets nothing more', async () => {
    deadlineWorld({ ...world(), queued: [`admin_verification_overdue:waiting:${hoursFromNow(0)}`, `verification_reminder:remind:${hoursFromNow(10)}`] });
    const result = await enforceVerificationDeadlines(NOW);
    expect(result).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('sends no reminder once the deadline has passed: the booking that was to be reminded is cancelled instead', async () => {
    // With the clock 11 hours later 'remind' is past its deadline: it is cancelled, not reminded, and nothing else is.
    deadlineWorld(world());
    const later = new Date(NOW.getTime() + 11 * 3_600_000);
    const result = await enforceVerificationDeadlines(later);
    expect(result.reminded).toBe(0);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'remind', by: 'deadline' }));
    expect(enqueueEmail.mock.calls.every(([e]) => e.template !== 'verification_reminder')).toBe(true);
  });

  it('does not remind a renter who owes nothing, even within a day of the deadline', async () => {
    // The driver was submitted and waits for the admin's review; the deadline is 10 hours away.
    deadlineWorld({ bookings: [bookingRow('quiet', 34)], drivers: { quiet: driverRow({ id: 'd-quiet', status: 'submitted' }) } });
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('gives a booking paid late 3 hours from the payment before cancelling it', async () => {
    const late = { ...bookingRow('late', 24), paid_at: hoursFromNow(-1) };
    deadlineWorld({ bookings: [late], drivers: { late: driverRow({ id: 'd-late', status: 'draft', licence_number: '' }) } });
    // Paid an hour ago: 2 hours of its 3 are left, so it is reminded, not cancelled.
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
    expect(cancelBooking).not.toHaveBeenCalled();
    // Two hours later the 3 hours are over.
    expect(await enforceVerificationDeadlines(new Date(NOW.getTime() + 2 * 3_600_000))).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
  });

  it('carries on with the other bookings when one fails, without logging anything personal', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelBooking.mockImplementation(async ({ bookingId }: { bookingId: string }) => {
      if (bookingId === 'owes') throw new Error('rpc failed');
      return { ok: true };
    });
    deadlineWorld({
      bookings: [bookingRow('owes', 24), bookingRow('owes-too', 24), bookingRow('waiting', 24)],
      drivers: { owes: driverRow({ id: 'a', status: 'draft', licence_number: '' }), 'owes-too': driverRow({ id: 'b', status: 'draft', licence_number: '' }), waiting: driverRow({ id: 'c', status: 'submitted' }) },
    });
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 1, alerted: 1, reminded: 0 });
    expect(log).toHaveBeenCalledWith('[deadlines] verification deadline failed', 'owes', 'rpc failed');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/example\.test|Aina|900101/);
    log.mockRestore();
  });

  it('queues the alert and the reminder once per deadline: a reminder for another deadline does not silence the new one', async () => {
    // 'remind' was reminded for its old deadline (a day later); its dates were moved, so the deadline it has now is a new one.
    deadlineWorld({ bookings: [bookingRow('remind', 34)], drivers: { remind: driverRow({ id: 'd-remind', status: 'correction_requested' }) }, queued: [`verification_reminder:remind:${hoursFromNow(34)}`] });
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: `verification_reminder:remind:${hoursFromNow(10)}` }));
  });

  it('does not cancel a booking just moved inside the verification window with papers owed, and reminds it for the new deadline', async () => {
    // Paid a week ago, moved an hour ago to a pickup 14 hours away: the 24-hour deadline is already past, but the move gives 3 hours.
    const moved = bookingRow('moved', 14);
    const world = { bookings: [moved], drivers: { moved: driverRow({ id: 'd-moved', status: 'draft', licence_number: '' }) }, moved: { moved: hoursFromNow(-1) } };
    deadlineWorld(world);
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
    expect(cancelBooking).not.toHaveBeenCalled();
    expect(enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: `verification_reminder:moved:${hoursFromNow(2)}`, template: 'verification_reminder', data: { deadline: hoursFromNow(2) } }),
    );
    // Once the 3 hours have run out the renter is cancelled as before.
    vi.clearAllMocks();
    cancelBooking.mockResolvedValue({ ok: true });
    deadlineWorld(world);
    expect((await enforceVerificationDeadlines(new Date(NOW.getTime() + 3 * 3_600_000))).cancelled).toBe(1);
    // The same booking, never moved, would have been cancelled at once.
    vi.clearAllMocks();
    cancelBooking.mockResolvedValue({ ok: true });
    deadlineWorld({ ...world, moved: {} });
    expect((await enforceVerificationDeadlines(NOW)).cancelled).toBe(1);
  });

  it('reads the moves of the bookings it looks at, newest first', async () => {
    const fake = deadlineWorld(world());
    await enforceVerificationDeadlines(NOW);
    const read = fake.calls.find((c) => c.table === 'audit_log')!;
    expect(hasFilter(read, 'eq', 'action', 'booking.moved')).toBe(true);
    expect(hasFilter(read, 'order', 'created_at', 'desc')).toBe(true);
  });

  it('does not count a booking that was already cancelled by someone else in the meantime', async () => {
    cancelBooking.mockResolvedValue({ ok: false, code: 'not_cancellable' });
    deadlineWorld(world());
    expect((await enforceVerificationDeadlines(NOW)).cancelled).toBe(0);
  });

  it('does nothing when no booking is near its deadline', async () => {
    deadlineWorld({ bookings: [], drivers: {} });
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
    expect(cancelBooking).not.toHaveBeenCalled();
  });
});

describe('cancelForExpiredPapers', () => {
  // "Now" is 20 March; pickups were on the 10th and the 12th.
  const NOW_PAPERS = new Date('2031-03-20T04:00:00Z');
  const picked = (id: string, startsAtIso: string, vehicles: Record<string, string | null>) => ({ id, starts_at: startsAtIso, vehicles });

  function papersWorld(carsWithExpiredPaper: string[], bookings: ReturnType<typeof picked>[]) {
    const fake = fakeSupabase((call) => {
      if (call.table === 'vehicles') return { data: carsWithExpiredPaper.map((id) => ({ id })) };
      if (call.table === 'bookings') return { data: bookings };
      return {};
    });
    state.client = fake.client;
    return fake;
  }

  it('cancels a booking whose pickup time has arrived while the car’s road tax or insurance ran out before the pickup date', async () => {
    papersWorld(['car'], [picked('tax', '2031-03-10T02:00:00Z', { road_tax_expiry: '2031-03-09', insurance_expiry: '2032-01-01' }), picked('cover', '2031-03-10T02:00:00Z', { road_tax_expiry: '2032-01-01', insurance_expiry: '2031-03-01' })]);
    expect(await cancelForExpiredPapers(NOW_PAPERS)).toBe(2);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'tax', by: 'expired_papers', actor: null }));
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'cover', by: 'expired_papers', actor: null }));
  });

  it('leaves a booking whose papers were valid on the pickup date, even if they have run out since', async () => {
    papersWorld(['car'], [picked('fine', '2031-03-10T02:00:00Z', { road_tax_expiry: '2031-03-10', insurance_expiry: '2031-03-12' })]);
    // Expired on the pickup date itself is still valid that day (the quote refuses only a date after the expiry).
    expect(await cancelForExpiredPapers(NOW_PAPERS)).toBe(0);
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it('judges the pickup by its Kuala Lumpur date: 00:30 on the 10th is still the 9th in UTC', async () => {
    papersWorld(['car'], [picked('early-morning', '2031-03-09T16:30:00Z', { road_tax_expiry: '2031-03-09', insurance_expiry: '2032-01-01' })]);
    expect(await cancelForExpiredPapers(NOW_PAPERS)).toBe(1);
  });

  it('reads only confirmed, not started bookings whose pickup time has arrived, on cars with an expired paper', async () => {
    const fake = papersWorld(['car'], []);
    await cancelForExpiredPapers(NOW_PAPERS);
    const read = fake.calls.find((c) => c.table === 'bookings')!;
    expect(hasFilter(read, 'eq', 'status', 'confirmed')).toBe(true);
    expect(hasFilter(read, 'eq', 'rental_status', 'not_started')).toBe(true);
    expect(hasFilter(read, 'lte', 'starts_at', NOW_PAPERS.toISOString())).toBe(true);
    expect(read.filters.some(([kind, column, value]) => kind === 'in' && column === 'vehicle_id' && JSON.stringify(value) === '["car"]')).toBe(true);
    expect(hasFilter(read, 'order', 'starts_at', 'asc')).toBe(true);
  });

  it('reads no bookings when no car has an expired paper', async () => {
    const fake = papersWorld([], []);
    expect(await cancelForExpiredPapers(NOW_PAPERS)).toBe(0);
    expect(fake.calls.some((c) => c.table === 'bookings')).toBe(false);
  });

  it('carries on with the other bookings when one fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelBooking.mockImplementation(async ({ bookingId }: { bookingId: string }) => {
      if (bookingId === 'first') throw new Error('rpc failed');
      return { ok: true };
    });
    papersWorld(['car'], [picked('first', '2031-03-10T02:00:00Z', { road_tax_expiry: '2031-03-01', insurance_expiry: null }), picked('second', '2031-03-12T02:00:00Z', { road_tax_expiry: '2031-03-01', insurance_expiry: null })]);
    expect(await cancelForExpiredPapers(NOW_PAPERS)).toBe(1);
    expect(log).toHaveBeenCalledWith('[deadlines] expired papers failed', 'first', 'rpc failed');
    log.mockRestore();
  });
});
