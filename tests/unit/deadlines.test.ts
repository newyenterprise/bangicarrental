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

const { canMarkNoShow, cancelAllowedFrom, cancelForExpiredPapers, deadlineAppliesToRenter, enforceVerificationDeadlines, lastMoveOf, noShowFrom, renterOwes, renterTurnSince, verificationDeadline } = await import('@/lib/deadlines');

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

describe('verificationDeadline after a step became the renter’s late', () => {
  const hoursBeforePickup = (h: number) => new Date(startsAt.getTime() - h * 3_600_000);

  it('gives 3 hours from the moment the step became the renter’s when that is later than the payment and the move', () => {
    const turn = hoursBeforePickup(10);
    expect(verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24, hoursBeforePickup(50), turn).getTime()).toBe(turn.getTime() + 3 * 3_600_000);
  });

  it('keeps the normal deadline when the step became the renter’s long before it, and ignores a step older than the payment or the move', () => {
    expect(verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24, null, hoursBeforePickup(100)).toISOString()).toBe('2031-03-09T02:00:00.000Z');
    const movedAt = hoursBeforePickup(12);
    expect(verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24, movedAt, hoursBeforePickup(20)).getTime()).toBe(movedAt.getTime() + 3 * 3_600_000);
    expect(verificationDeadline(startsAt, hoursBeforePickup(24 * 7), 24, null, null).toISOString()).toBe('2031-03-09T02:00:00.000Z');
  });
});

describe('renterTurnSince', () => {
  const driver = (over: Record<string, unknown>) => ({ status: 'approved', reviewed_at: null, updated_at: '2031-03-01T00:00:00Z', linked_at: '2031-02-01T00:00:00Z', ...over }) as Parameters<typeof renterTurnSince>[1][number];
  const pending = { status: 'pending_signature', created_at: '2031-03-05T00:00:00Z' } as const;

  it('is when the agreement waiting for the renter’s signature was made', () => {
    expect(renterTurnSince({ next: 'sign' }, [driver({})], pending)?.toISOString()).toBe('2031-03-05T00:00:00.000Z');
  });

  it('is when the correction was asked for, for a driver sent back', () => {
    expect(renterTurnSince({ next: 'correct' }, [driver({ status: 'correction_requested', reviewed_at: '2031-03-06T00:00:00Z', updated_at: '2031-03-06T00:00:00Z' })], null)?.toISOString()).toBe('2031-03-06T00:00:00.000Z');
    // No review time on record: its last change stands in.
    expect(renterTurnSince({ next: 'correct' }, [driver({ status: 'correction_requested', updated_at: '2031-03-04T00:00:00Z' })], null)?.toISOString()).toBe('2031-03-04T00:00:00.000Z');
  });

  it('is a draft’s last change, or the moment it was put on the booking when that came later', () => {
    expect(renterTurnSince({ next: 'upload' }, [driver({ status: 'draft', updated_at: '2031-03-07T00:00:00Z' })], null)?.toISOString()).toBe('2031-03-07T00:00:00.000Z');
    expect(renterTurnSince({ next: 'details' }, [driver({ status: 'draft', linked_at: '2031-03-07T12:00:00Z' })], null)?.toISOString()).toBe('2031-03-07T12:00:00.000Z');
  });

  it('counts the approval of the last driver while the agreement waits for the signature, even with no new agreement', () => {
    const drivers = [driver({ reviewed_at: '2031-03-08T03:00:00Z' }), driver({ reviewed_at: '2031-03-06T00:00:00Z' })];
    expect(renterTurnSince({ next: 'sign' }, drivers, pending)?.toISOString()).toBe('2031-03-08T03:00:00.000Z');
    // Not while the next step is not the signature.
    expect(renterTurnSince({ next: 'review' }, [driver({ reviewed_at: '2031-03-08T03:00:00Z' }), driver({ status: 'submitted' })], pending)).toBeNull();
  });

  it('takes the latest of everything the renter owes, and leaves out what they do not owe', () => {
    const drivers = [driver({ status: 'draft', updated_at: '2031-03-02T00:00:00Z' }), driver({ updated_at: '2031-03-08T00:00:00Z', linked_at: '2031-03-08T00:00:00Z' }), driver({ status: 'submitted', updated_at: '2031-03-09T00:00:00Z' })];
    expect(renterTurnSince({ next: 'upload' }, drivers, null)?.toISOString()).toBe('2031-03-02T00:00:00.000Z');
    // A signed agreement, or one the renter is not asked to sign yet, does not count.
    expect(renterTurnSince({ next: 'ready' }, [driver({})], { status: 'signed', created_at: '2031-03-09T00:00:00Z' })).toBeNull();
    expect(renterTurnSince({ next: 'review' }, [driver({ status: 'submitted' })], pending)).toBeNull();
  });
});

describe('cancelAllowedFrom', () => {
  const D = new Date('2031-03-09T02:00:00Z');
  const at = (h: number) => new Date(D.getTime() + h * 3_600_000).toISOString();
  const key = (deadline: string) => `verification_reminder:b1:${deadline}`;

  it('is the deadline when the reminder of it was queued 3 hours or more before', () => {
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: key(D.toISOString()), created_at: at(-24) }])?.toISOString()).toBe(D.toISOString());
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: key(D.toISOString()), created_at: at(-3) }])?.toISOString()).toBe(D.toISOString());
  });

  it('is 3 hours after a reminder queued later than that, or after a late reminder queued once the deadline had passed', () => {
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: key(D.toISOString()), created_at: at(-2) }])?.toISOString()).toBe(at(1));
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: key(at(5)), created_at: at(2) }])?.toISOString()).toBe(at(5));
  });

  it('is null without a reminder that counts: none, another booking’s, or one queued before for another deadline', () => {
    expect(cancelAllowedFrom('b1', D, [])).toBeNull();
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: `verification_reminder:b2:${D.toISOString()}`, created_at: at(-24) }])).toBeNull();
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: key(at(-20)), created_at: at(-30) }])).toBeNull();
    expect(cancelAllowedFrom('b1', D, [{ dedupe_key: `admin_verification_overdue:b1:${D.toISOString()}`, created_at: at(1) }])).toBeNull();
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
/** The renter's reminder of the deadline `deadlineIso`, queued at `at` (a day before NOW unless given). */
const reminded = (id: string, deadlineIso: string, at = hoursFromNow(-24)) => ({ key: `verification_reminder:${id}:${deadlineIso}`, at });

const driverRow = (over: Record<string, unknown> = {}) => ({
  id: 'd', owner_id: 'u', is_self: false, full_name: 'Aina', id_type: 'mykad', id_number: '900101-10-1234', date_of_birth: '1990-01-01', phone: '012', address: 'x',
  licence_number: 'L1', licence_expiry: '2035-01-01', status: 'approved', correction_reason: null, submitted_at: null, reviewed_at: null, created_at: '2031-01-01T00:00:00Z', updated_at: '2031-01-01T00:00:00Z',
  ...over,
});

const MODERATE = { preset: 'moderate', tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 };

/**
 * As the database answers a filter the steps use: equals, in, `not is null`, and the time comparisons on ISO strings
 * (all in UTC, so they compare as text).
 */
function matches(row: Record<string, unknown>, [kind, column, value]: [string, string, unknown]): boolean {
  const field = row[column];
  if (kind === 'eq') return field === value;
  if (kind === 'in') return (value as unknown[]).includes(field);
  if (kind === 'not') return value === 'is.null' ? field !== null && field !== undefined : true;
  if (kind === 'gt') return String(field) > String(value);
  if (kind === 'lte') return String(field) <= String(value);
  return true;
}

/** A confirmed, paid booking whose pickup is `pickupInHours` from now, paid a week before. */
const bookingRow = (id: string, pickupInHours: number) => ({
  id, status: 'confirmed', payment_status: 'paid', rental_status: 'not_started', source: 'online',
  starts_at: hoursFromNow(pickupInHours), ends_at: hoursFromNow(pickupInHours + 48), paid_at: hoursFromNow(-24 * 7), created_at: hoursFromNow(-24 * 7),
  customer_email: `${id}@example.test`, locale: 'en',
  // Made under the cancellation rules, as every booking made from this release on is.
  cancellation_policy: MODERATE as Record<string, unknown> | null,
});

type World = {
  bookings: ReturnType<typeof bookingRow>[];
  /** One driver per booking, or several (the main driver first). */
  drivers: Record<string, ReturnType<typeof driverRow> | ReturnType<typeof driverRow>[]>;
  signed?: string[];
  pending?: string[];
  /** When each booking's current agreement was made; a week before NOW when not given. */
  agreementAt?: Record<string, string>;
  /** When each booking's drivers were put on it, by driver id; the first of January when not given. */
  linkedAt?: Record<string, string>;
  /** Emails already queued: a key (queued a day before NOW), or a key with when it was queued. */
  queued?: (string | { key: string; at: string })[];
  moved?: Record<string, string>;
};

/**
 * With `filtered` the fake answers the bookings query as the database would for its filters (see matches), so a test can see
 * which bookings the function asks for; without it every booking comes back, to test what the function does with one.
 */
function deadlineWorld(world: World, filtered = false) {
  const fake = fakeSupabase((call) => {
    if (call.table === 'bookings') {
      const wanted = world.bookings.filter((b) => !filtered || call.filters.every((f) => matches(b as Record<string, unknown>, f)));
      return { data: wanted };
    }
    if (call.table === 'booking_drivers') {
      return {
        data: world.bookings.flatMap((b, i) =>
          [world.drivers[b.id] ?? []].flat().map((d, j) => ({ booking_id: b.id, is_primary: j === 0, created_at: world.linkedAt?.[d.id] ?? `2031-01-01T00:00:0${i}Z`, drivers: d })),
        ),
      };
    }
    if (call.table === 'agreements') {
      const made = (id: string) => world.agreementAt?.[id] ?? hoursFromNow(-24 * 7);
      return {
        data: [
          ...(world.signed ?? []).map((id) => ({ booking_id: id, status: 'signed', created_at: made(id) })),
          ...(world.pending ?? []).map((id) => ({ booking_id: id, status: 'pending_signature', created_at: made(id) })),
        ],
      };
    }
    if (call.table === 'documents') return { data: Object.values(world.drivers).flat().flatMap((d) => (['identity', 'licence'] as const).map((kind) => ({ id: `${d.id}-${kind}`, driver_id: d.id, kind, status: 'active' }))) };
    if (call.table === 'email_outbox') {
      return {
        data: (world.queued ?? [])
          .map((q) => (typeof q === 'string' ? { key: q, at: hoursFromNow(-24) } : q))
          .map(({ key, at }) => ({ dedupe_key: key, booking_id: key.split(':')[1], created_at: at })),
      };
    }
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
    // 'owes' was reminded of its deadline a day before it, as every booking that reaches its deadline owing has been.
    queued: [reminded('owes', hoursFromNow(0))],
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

  it('leaves alone a booking made before the cancellation rules (no cancellation_policy), even with a draft driver past the deadline', async () => {
    const draft = (id: string) => driverRow({ id: 'd-' + id, status: 'draft', licence_number: '' });
    const bookings = [{ ...bookingRow('old', 24), cancellation_policy: null }, { ...bookingRow('old-soon', 34), cancellation_policy: null }, bookingRow('new', 24)];
    const fake = deadlineWorld({ bookings, drivers: Object.fromEntries(bookings.map((b) => [b.id, draft(b.id)])), queued: [reminded('new', hoursFromNow(0))] }, true);
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
    expect(cancelBooking).toHaveBeenCalledTimes(1);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'new' }));
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(hasFilter(fake.calls.find((c) => c.table === 'bookings')!, 'not', 'cancellation_policy', 'is.null')).toBe(true);
  });

  it('leaves alone a booking whose pickup time has passed without the car being picked up', async () => {
    const draft = (id: string) => driverRow({ id: 'd-' + id, status: 'draft', licence_number: '' });
    const bookings = [bookingRow('past', -48), bookingRow('just-past', 0), bookingRow('waiting-past', -2)];
    const fake = deadlineWorld({ bookings, drivers: { past: draft('past'), 'just-past': draft('just-past'), 'waiting-past': driverRow({ id: 'd-w', status: 'submitted' }) } }, true);
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
    expect(cancelBooking).not.toHaveBeenCalled();
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(hasFilter(fake.calls.find((c) => c.table === 'bookings')!, 'gt', 'starts_at', NOW.toISOString())).toBe(true);
  });

  it('still acts on an online booking that was partly refunded', async () => {
    deadlineWorld({ bookings: [{ ...bookingRow('partly', 24), payment_status: 'partially_refunded' }], drivers: { partly: driverRow({ id: 'd-partly', status: 'draft', licence_number: '' }) }, queued: [reminded('partly', hoursFromNow(0))] }, true);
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
    deadlineWorld({ ...world(), queued: [reminded('owes', hoursFromNow(0)), `admin_verification_overdue:waiting:${hoursFromNow(0)}`, `verification_reminder:remind:${hoursFromNow(10)}`] });
    const result = await enforceVerificationDeadlines(NOW);
    expect(result).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('sends no reminder once the deadline has passed: the booking that was to be reminded is cancelled instead', async () => {
    // With the clock 11 hours later 'remind' is past its deadline, of which it was reminded at NOW: it is cancelled, not
    // reminded, and nothing else is.
    deadlineWorld({ ...world(), queued: [reminded('owes', hoursFromNow(0)), reminded('remind', hoursFromNow(10), hoursFromNow(0))] });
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
    const world = { bookings: [late], drivers: { late: driverRow({ id: 'd-late', status: 'draft', licence_number: '' }) } };
    deadlineWorld(world);
    // Paid an hour ago: 2 hours of its 3 are left, so it is reminded, not cancelled.
    expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
    expect(cancelBooking).not.toHaveBeenCalled();
    // Two hours later the 3 hours are over (it was reminded by the run just after the payment).
    deadlineWorld({ ...world, queued: [reminded('late', hoursFromNow(2), hoursFromNow(-1))] });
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
      queued: [reminded('owes', hoursFromNow(0)), reminded('owes-too', hoursFromNow(0))],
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
    deadlineWorld({ ...world, queued: [reminded('moved', hoursFromNow(2), hoursFromNow(0))] });
    expect((await enforceVerificationDeadlines(new Date(NOW.getTime() + 3 * 3_600_000))).cancelled).toBe(1);
    // The same booking, never moved (and reminded a day before its deadline), would have been cancelled at once.
    vi.clearAllMocks();
    cancelBooking.mockResolvedValue({ ok: true });
    deadlineWorld({ ...world, moved: {}, queued: [reminded('moved', hoursFromNow(-10), hoursFromNow(-34))] });
    expect((await enforceVerificationDeadlines(NOW)).cancelled).toBe(1);
  });

  describe('a step that became the renter’s after the ordinary deadline', () => {
    // Paid a week ago, pickup in 14 hours: the ordinary 24-hour deadline was 10 hours ago. The step became the renter's
    // an hour ago, so they have until 2 hours from now.
    const LATER = new Date(NOW.getTime() + 3 * 3_600_000);
    const anHourAgo = hoursFromNow(-1);
    const newDeadline = hoursFromNow(2);

    async function expectGraceThenCancel(world: World, id: string) {
      deadlineWorld(world);
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
      expect(cancelBooking).not.toHaveBeenCalled();
      expect(enqueueEmail).toHaveBeenCalledWith(
        expect.objectContaining({ dedupeKey: `verification_reminder:${id}:${newDeadline}`, template: 'verification_reminder', bookingId: id, data: { deadline: newDeadline } }),
      );
      // Three hours on, the renter still owes it: cancelled.
      vi.clearAllMocks();
      cancelBooking.mockResolvedValue({ ok: true });
      deadlineWorld({ ...world, queued: [reminded(id, newDeadline, hoursFromNow(0))] });
      expect(await enforceVerificationDeadlines(LATER)).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
      expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: id, by: 'deadline' }));
    }

    it('gives a late approval 3 hours from the agreement it made for the renter to sign', async () => {
      await expectGraceThenCancel({ bookings: [bookingRow('approved', 14)], drivers: { approved: driverRow({ id: 'd-approved' }) }, pending: ['approved'], agreementAt: { approved: anHourAgo } }, 'approved');
    });

    it('gives a correction asked for late 3 hours from the review', async () => {
      const sentBack = driverRow({ id: 'd-sent-back', status: 'correction_requested', reviewed_at: anHourAgo, updated_at: anHourAgo });
      await expectGraceThenCancel({ bookings: [bookingRow('sent-back', 14)], drivers: { 'sent-back': sentBack } }, 'sent-back');
    });

    it('gives a ready booking whose renter uploaded a new document 3 hours from the upload, which put the driver back to draft', async () => {
      const reuploaded = driverRow({ id: 'd-reupload', status: 'draft', reviewed_at: hoursFromNow(-48), updated_at: anHourAgo });
      await expectGraceThenCancel({ bookings: [bookingRow('reupload', 14)], drivers: { reupload: reuploaded }, signed: ['reupload'] }, 'reupload');
    });

    it('gives a changed driver list 3 hours from the new agreement, or from a driver added who still owes details', async () => {
      // An approved driver was added: the new agreement waits for the renter's signature.
      const added = driverRow({ id: 'd-added' });
      await expectGraceThenCancel(
        { bookings: [bookingRow('list', 14)], drivers: { list: [driverRow({ id: 'd-main' }), added] }, linkedAt: { 'd-added': anHourAgo }, pending: ['list'], agreementAt: { list: anHourAgo } },
        'list',
      );
      vi.clearAllMocks();
      cancelBooking.mockResolvedValue({ ok: true });
      // A draft driver from the account, last changed long ago, was added: it became the renter's on this booking when added.
      const draft = driverRow({ id: 'd-draft', status: 'draft', licence_number: '', updated_at: '2031-01-15T00:00:00Z' });
      await expectGraceThenCancel({ bookings: [bookingRow('draft-added', 14)], drivers: { 'draft-added': [driverRow({ id: 'd-main2' }), draft] }, linkedAt: { 'd-draft': anHourAgo }, signed: ['draft-added'] }, 'draft-added');
    });

    it('still cancels at once a renter who never did anything: the ordinary deadline stands', async () => {
      // The draft was last changed and put on the booking before the payment, and the agreement was made a week ago.
      // Each was reminded of the ordinary deadline (10 hours ago) a day before it.
      const untouched = driverRow({ id: 'd-untouched', status: 'draft', licence_number: '', updated_at: hoursFromNow(-24 * 8) });
      deadlineWorld({ bookings: [bookingRow('untouched', 14)], drivers: { untouched }, queued: [reminded('untouched', hoursFromNow(-10), hoursFromNow(-34))] });
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
      expect(enqueueEmail).not.toHaveBeenCalled();
      vi.clearAllMocks();
      cancelBooking.mockResolvedValue({ ok: true });
      deadlineWorld({ bookings: [bookingRow('unsigned', 14)], drivers: { unsigned: driverRow({ id: 'd-unsigned' }) }, pending: ['unsigned'], queued: [reminded('unsigned', hoursFromNow(-10), hoursFromNow(-34))] });
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
    });
  });

  describe('never cancelled without a reminder of the deadline queued 3 hours before', () => {
    const minutes = (m: number) => new Date(NOW.getTime() + m * 60_000);
    const iso = (m: number) => minutes(m).toISOString();
    const again = () => {
      vi.clearAllMocks();
      cancelBooking.mockResolvedValue({ ok: true });
    };

    it('gives a late approval that made no new agreement 3 hours from the approval (pickup Saturday 10:00, deadline Friday 10:00)', async () => {
      // NOW is Friday 11:01. Agreement v1 waits since Monday; on Wednesday a licence photo was corrected and sent again, so
      // the renter owed nothing at the deadline and was never reminded; the admin was alerted at 10:00 and approved at 11:00.
      const pickupInHours = 23 - 1 / 60;
      const deadline = iso(-61);
      const world: World = {
        bookings: [bookingRow('friday', pickupInHours)],
        drivers: { friday: driverRow({ id: 'd-friday', reviewed_at: iso(-1), updated_at: iso(-1) }) },
        pending: ['friday'],
        agreementAt: { friday: hoursFromNow(-24 * 4) },
        queued: [{ key: `admin_verification_overdue:friday:${deadline}`, at: deadline }],
      };
      deadlineWorld(world);
      // 11:01: not cancelled; reminded of 14:00.
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
      expect(cancelBooking).not.toHaveBeenCalled();
      expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: `verification_reminder:friday:${iso(179)}`, template: 'verification_reminder', data: { deadline: iso(179) } }));
      const remindedThen = { ...world, queued: [...world.queued!, reminded('friday', iso(179), iso(0))] };
      // 14:00: the reminder is 2 hours 59 minutes old: not yet.
      again();
      deadlineWorld(remindedThen);
      expect(await enforceVerificationDeadlines(minutes(179))).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
      expect(cancelBooking).not.toHaveBeenCalled();
      // 14:01, still unsigned: cancelled.
      again();
      deadlineWorld(remindedThen);
      expect(await enforceVerificationDeadlines(minutes(180))).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
      // Signed meanwhile: ready, never cancelled.
      again();
      deadlineWorld({ ...remindedThen, pending: [], signed: ['friday'] });
      expect(await enforceVerificationDeadlines(minutes(180))).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
      expect(cancelBooking).not.toHaveBeenCalled();
    });

    it('gives an approval an hour before the deadline 3 hours from the approval', async () => {
      // Deadline in an hour (pickup in 25); the last driver approved now, the agreement waiting since Monday.
      const world: World = {
        bookings: [bookingRow('close', 25)],
        drivers: { close: driverRow({ id: 'd-close', reviewed_at: iso(0), updated_at: iso(0) }) },
        pending: ['close'],
        agreementAt: { close: hoursFromNow(-24 * 4) },
      };
      deadlineWorld(world);
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
      expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: `verification_reminder:close:${iso(180)}` }));
      const remindedThen = { ...world, queued: [reminded('close', iso(180), iso(0))] };
      again();
      deadlineWorld(remindedThen);
      expect((await enforceVerificationDeadlines(minutes(120))).cancelled).toBe(0);
      again();
      deadlineWorld(remindedThen);
      expect((await enforceVerificationDeadlines(minutes(180))).cancelled).toBe(1);
    });

    it('reminds a renter the task never reminded (it did not run), with 3 hours from now, and cancels only 3 hours later', async () => {
      // The ordinary deadline passed 10 hours ago and no reminder was ever queued.
      const world: World = { bookings: [bookingRow('gap', 14)], drivers: { gap: driverRow({ id: 'd-gap', status: 'draft', licence_number: '', updated_at: hoursFromNow(-24 * 8) }) } };
      const fake = deadlineWorld(world);
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 1 });
      // One read of what was queued for these bookings, with when it was queued.
      const read = fake.calls.filter((c) => c.table === 'email_outbox');
      expect(read).toHaveLength(1);
      expect(read[0].filters.some(([kind, column, value]) => kind === 'in' && column === 'booking_id' && JSON.stringify(value) === '["gap"]')).toBe(true);
      expect(read[0].filters.some(([kind, column, value]) => kind === 'in' && column === 'template' && JSON.stringify(value) === '["admin_verification_overdue","verification_reminder"]')).toBe(true);
      expect(cancelBooking).not.toHaveBeenCalled();
      expect(enqueueEmail).toHaveBeenCalledWith(
        expect.objectContaining({ dedupeKey: `verification_reminder:gap:${iso(180)}`, to: 'gap@example.test', template: 'verification_reminder', data: { deadline: iso(180) } }),
      );
      // The next run finds that reminder: no second one, no cancellation.
      const remindedThen = { ...world, queued: [reminded('gap', iso(180), iso(0))] };
      again();
      deadlineWorld(remindedThen);
      expect(await enforceVerificationDeadlines(minutes(1))).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
      expect(enqueueEmail).not.toHaveBeenCalled();
      again();
      deadlineWorld(remindedThen);
      expect(await enforceVerificationDeadlines(minutes(180))).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
    });

    it('still cancels at the deadline a renter reminded of it a day before', async () => {
      deadlineWorld({ bookings: [bookingRow('ordinary', 24)], drivers: { ordinary: driverRow({ id: 'd-ord', status: 'draft', licence_number: '' }) }, queued: [reminded('ordinary', iso(0))] });
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 1, alerted: 0, reminded: 0 });
      expect(enqueueEmail).not.toHaveBeenCalled();
    });

    it('does not cancel yet when the reminder of the deadline was queued only 2 hours ago, and queues no other', async () => {
      // Deadline an hour ago (pickup in 23); reminded 2 hours ago.
      deadlineWorld({ bookings: [bookingRow('recent', 23)], drivers: { recent: driverRow({ id: 'd-rec', status: 'draft', licence_number: '' }) }, queued: [reminded('recent', iso(-60), iso(-120))] });
      expect(await enforceVerificationDeadlines(NOW)).toEqual({ cancelled: 0, alerted: 0, reminded: 0 });
      expect(cancelBooking).not.toHaveBeenCalled();
      expect(enqueueEmail).not.toHaveBeenCalled();
    });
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

describe('lastMoveOf, for the renter’s booking page', () => {
  it('is the latest move, or null for a booking never moved', async () => {
    state.client = fakeSupabase((call) => (call.table === 'audit_log' && hasFilter(call, 'in', 'booking_id') ? { data: [{ booking_id: 'b1', created_at: '2031-03-07T01:00:00Z' }] } : {})).client;
    expect((await lastMoveOf('b1'))?.toISOString()).toBe('2031-03-07T01:00:00.000Z');
    expect(await lastMoveOf('b2')).toBeNull();
  });

  it('counts a move that cannot be read as none, so the page still shows, and logs it without anything personal', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.client = fakeSupabase(() => ({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })).client;
    expect(await lastMoveOf('b1')).toBeNull();
    expect(log).toHaveBeenCalledWith('[deadlines] last move failed', 'b1', 'moves not loaded: 57014');
    log.mockRestore();
  });
});

describe('cancelForExpiredPapers', () => {
  // "Now" is 20 March; pickups were on the 10th and the 12th.
  const NOW_PAPERS = new Date('2031-03-20T04:00:00Z');
  const picked = (id: string, startsAtIso: string, vehicles: Record<string, string | null>, policy: Record<string, unknown> | null = MODERATE) => ({
    id, status: 'confirmed', rental_status: 'not_started', vehicle_id: 'car', starts_at: startsAtIso, cancellation_policy: policy, vehicles,
  });

  function papersWorld(carsWithExpiredPaper: string[], bookings: ReturnType<typeof picked>[]) {
    const fake = fakeSupabase((call) => {
      if (call.table === 'vehicles') return { data: carsWithExpiredPaper.map((id) => ({ id })) };
      // Answered as the database would for the step's filters.
      if (call.table === 'bookings') return { data: bookings.filter((b) => call.filters.every((f) => matches(b, f))) };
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

  it('leaves alone a booking made before the cancellation rules (no cancellation_policy)', async () => {
    const fake = papersWorld(['car'], [
      picked('old', '2031-03-10T02:00:00Z', { road_tax_expiry: '2031-03-01', insurance_expiry: '2032-01-01' }, null),
      picked('new', '2031-03-10T02:00:00Z', { road_tax_expiry: '2031-03-01', insurance_expiry: '2032-01-01' }),
    ]);
    expect(await cancelForExpiredPapers(NOW_PAPERS)).toBe(1);
    expect(cancelBooking).toHaveBeenCalledTimes(1);
    expect(cancelBooking).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'new' }));
    expect(hasFilter(fake.calls.find((c) => c.table === 'bookings')!, 'not', 'cancellation_policy', 'is.null')).toBe(true);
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
