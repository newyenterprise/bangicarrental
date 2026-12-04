import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { Quote } from '@/lib/types';
import { asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let car: string;

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

type HoldResult = { booking_id: string; reference: string; quote: Quote };

async function hold(vehicle: string, start: string, end: string, email = 'aina@example.test') {
  return (
    await one<{ r: HoldResult }>('select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r', [
      vehicle, start, end, 'Aina Test', email, '0123456789', 'ms', null,
    ])
  ).r;
}

type RequestResult = HoldResult & { host_respond_by: string; hold_expires_at: string };

async function request(vehicle: string, start: string, end: string, email = 'request@example.test', renter: string | null = null) {
  return (
    await one<{ r: RequestResult }>('select public.create_vehicle_request($1,$2,$3,$4,$5,$6,$7,$8) as r', [
      vehicle, start, end, 'Aina Test', email, '0123456789', 'ms', renter,
    ])
  ).r;
}

beforeAll(async () => {
  db = await createTestDb();
  const model = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  const host = await createHost(db, await createUser(db, 'rules-a@example.test'));
  car = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'R-LISTED', 'REG R-LISTED', 'listed', 12000, 20000) returning id`,
      [model, host],
    )
  ).id;
  await db.query('update app_settings set community_bookings_enabled = true');
});

describe('cancellation settings', () => {
  it('start with the three presets and the host cancellation settings', async () => {
    const s = await one<Record<string, unknown>>(
      'select cancellation_presets, host_cancel_penalty_sen, host_cancel_flag_count, host_cancel_flag_days, no_show_wait_minutes from app_settings',
    );
    expect(s).toEqual({
      cancellation_presets: {
        flexible: { tiers: [{ hours_before: 24, refund_pct: 100 }], after_pct: 0 },
        moderate: { tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 },
        strict: { tiers: [{ hours_before: 168, refund_pct: 100 }, { hours_before: 72, refund_pct: 50 }], after_pct: 0 },
      },
      host_cancel_penalty_sen: 5000,
      host_cancel_flag_count: 3,
      host_cancel_flag_days: 90,
      no_show_wait_minutes: 120,
    });
  });

  it('refuse presets that are not a JSON object, and numbers outside their limits', async () => {
    for (const sql of [
      "update app_settings set cancellation_presets = '[]'::jsonb",
      "update app_settings set cancellation_presets = '\"strict\"'::jsonb",
      'update app_settings set host_cancel_penalty_sen = -1',
      'update app_settings set host_cancel_flag_count = 0',
      'update app_settings set host_cancel_flag_days = 0',
      'update app_settings set no_show_wait_minutes = -1',
    ]) {
      await expect(db.query(sql)).rejects.toThrow(/check constraint/);
    }
  });
});

describe('a car\'s cancellation rule', () => {
  it('is moderate until the host chooses another, and only the three are allowed', async () => {
    expect((await one<{ p: string }>('select cancellation_preset as p from vehicles where id = $1', [car])).p).toBe('moderate');
    await expect(db.query("update vehicles set cancellation_preset = 'lenient' where id = $1", [car])).rejects.toThrow(/check constraint/);
  });

  it('is quoted from the car\'s preset and the settings', async () => {
    const q = (await one<{ q: Quote & { cancellation_policy: unknown } }>('select public.quote_vehicle($1,$2,$3) as q', [car, at(3), at(5)])).q;
    expect(q.cancellation_policy).toEqual({ preset: 'moderate', tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 });
  });
});

describe('the policy on a booking', () => {
  it('is copied from a strict car when the hold is made, and later changes to the settings or the car do not alter it', async () => {
    await db.query("update vehicles set cancellation_preset = 'strict' where id = $1", [car]);
    const held = await hold(car, at(10), at(12));
    const strictPolicy = { preset: 'strict', tiers: [{ hours_before: 168, refund_pct: 100 }, { hours_before: 72, refund_pct: 50 }], after_pct: 0 };
    expect(held.quote).toMatchObject({ cancellation_policy: strictPolicy });
    const read = async () => (await one<{ p: unknown }>('select cancellation_policy as p from bookings where id = $1', [held.booking_id])).p;
    expect(await read()).toEqual(strictPolicy);

    await db.query(
      `update app_settings set cancellation_presets = jsonb_set(cancellation_presets, '{strict}', '{"tiers":[{"hours_before":24,"refund_pct":80}],"after_pct":10}')`,
    );
    await db.query("update vehicles set cancellation_preset = 'flexible' where id = $1", [car]);
    expect(await read()).toEqual(strictPolicy);

    // a booking made now takes the new rule
    const later = await hold(car, at(20), at(22), 'later@example.test');
    expect(
      (await one<{ p: unknown }>('select cancellation_policy as p from bookings where id = $1', [later.booking_id])).p,
    ).toEqual({ preset: 'flexible', tiers: [{ hours_before: 24, refund_pct: 100 }], after_pct: 0 });
  });

  it('only records who cancelled as renter, host, admin, no_show or system', async () => {
    const id = (await hold(car, at(28), at(29), 'who@example.test')).booking_id;
    await expect(db.query("update bookings set cancelled_by = 'stranger' where id = $1", [id])).rejects.toThrow(/check constraint/);
    await db.query("update bookings set cancelled_by = 'no_show' where id = $1", [id]);
  });
});

describe('cancelling with an outcome', () => {
  let admin: string;
  let businessCar: string;

  const pay = async (bookingId: string) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, total_sen])).r).toBe('paid');
  };
  /** An outcome as cancellationOutcome gives it; the rental parts must add up to what was paid for the rental. */
  const outcome = (by: string, rentalRefundSen: number, keptRentalSen: number) => ({
    by, refundPct: keptRentalSen === 0 ? 100 : 50, rentalRefundSen, serviceFeeRefundSen: 0, depositRefundSen: 0, keptRentalSen,
    commissionSen: 0, hostEarningSen: keptRentalSen, hostPenaltySen: 0,
  });
  const mark = async (bookingId: string, by: string, out: unknown) =>
    (await one<{ r: boolean }>("select public.mark_booking_cancelled($1, $2, $3, 'Plans changed', $4) as r", [bookingId, by, JSON.stringify(out), admin])).r;
  const read = (bookingId: string) =>
    one<{ status: string; cancelled_by: string | null; cancellation_outcome: unknown; cancellation_settled_at: string | null; cancellation_reason: string | null }>(
      'select status, cancelled_by, cancellation_outcome, cancellation_settled_at, cancellation_reason from bookings where id = $1',
      [bookingId],
    );
  const occupied = async (bookingId: string) => (await db.query('select 1 from occupancy where booking_id = $1', [bookingId])).rows.length > 0;
  const earn = async (bookingId: string, amount: number) => (await one<{ r: string }>('select public.record_cancellation_earning($1, $2) as r', [bookingId, amount])).r;

  beforeAll(async () => {
    admin = await createUser(db, 'rules-admin@example.test', true);
    const serena = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
    businessCar = (await one<{ id: string }>('select v.id from vehicles v join hosts h on h.id = v.host_id where h.is_business and v.model_id = $1', [serena])).id;
  });

  it('stores who cancelled and the outcome, unsettled, and frees the dates', async () => {
    const b = (await hold(car, at(40), at(41), 'mark-paid@example.test')).booking_id; // 1 day: rental 12000
    await pay(b);
    const out = outcome('admin_policy', 6000, 6000);
    expect(await mark(b, 'admin_policy', out)).toBe(true);
    expect(await read(b)).toEqual({
      status: 'cancelled', cancelled_by: 'admin', cancellation_outcome: out, cancellation_settled_at: null, cancellation_reason: 'Plans changed',
    });
    expect(await occupied(b)).toBe(false);
    // The dates are free for someone else.
    expect((await hold(car, at(40), at(41), 'mark-next@example.test')).booking_id).toBeTruthy();
    // Asked again: the booking is already cancelled.
    expect(await mark(b, 'admin_policy', out)).toBe(false);
  });

  it('keeps the broad name of who cancelled: the system for a deadline or expired papers, the renter, host or no-show as they are', async () => {
    for (const [by, stored, day] of [['deadline', 'system', 44], ['expired_papers', 'system', 45], ['admin_full', 'admin', 46], ['renter', 'renter', 47], ['host', 'host', 48], ['no_show', 'no_show', 49]] as const) {
      const b = (await hold(car, at(day), at(day, 12), `mark-${by}@example.test`)).booking_id;
      // Never paid: nothing to give back or keep.
      expect(await mark(b, by, outcome(by, 0, 0))).toBe(true);
      expect((await read(b)).cancelled_by, by).toBe(stored);
    }
  });

  it('refuses a booking already picked up, and leaves it as it was', async () => {
    const b = (await hold(car, at(50), at(51), 'mark-picked@example.test')).booking_id;
    await pay(b);
    await db.query("update bookings set rental_status = 'picked_up' where id = $1", [b]);
    expect(await mark(b, 'host', outcome('host', 12000, 0))).toBe(false);
    expect(await read(b)).toMatchObject({ status: 'confirmed', cancelled_by: null, cancellation_outcome: null });
    expect(await occupied(b)).toBe(true);
  });

  it('refuses an outcome worked out before a payment landed, and changes nothing', async () => {
    const b = (await hold(car, at(52), at(53), 'mark-stale@example.test')).booking_id;
    const beforePayment = outcome('renter', 0, 0);
    await pay(b);
    await expect(mark(b, 'renter', beforePayment)).rejects.toThrow(/OUTCOME_STALE/);
    expect(await read(b)).toMatchObject({ status: 'confirmed', cancellation_outcome: null });
    expect(await occupied(b)).toBe(true);
    await expect(mark(b, 'stranger', outcome('renter', 12000, 0))).rejects.toThrow(/INVALID_BY/);
    await expect(mark(b, 'renter', { by: 'renter' })).rejects.toThrow(/INVALID_OUTCOME/);
  });

  it('records the earning of a cancellation once, under the same key as the earning of a return', async () => {
    const b = (await hold(car, at(54), at(55), 'earn-cancel@example.test')).booking_id;
    await pay(b);
    await expect(earn(b, 5400)).rejects.toThrow(/NOT_CANCELLED/);
    expect(await mark(b, 'renter', outcome('renter', 6000, 6000))).toBe(true);
    await expect(earn(b, 12001)).rejects.toThrow(/INVALID_AMOUNT/);
    await expect(earn(b, -1)).rejects.toThrow(/INVALID_AMOUNT/);
    expect(await earn(b, 5400)).toBe('recorded');
    expect(await earn(b, 5400)).toBe('duplicate');
    expect((await db.query('select kind, amount_sen, idempotency_key, payout_id from host_ledger where booking_id = $1', [b])).rows).toEqual([
      { kind: 'earning', amount_sen: 5400, idempotency_key: `earning:${b}`, payout_id: null },
    ]);
    expect(await one("select actor_role, metadata from audit_log where booking_id = $1 and action = 'host_earning.recorded'", [b])).toMatchObject({
      actor_role: 'system', metadata: { amount_sen: 5400, by: 'cancellation' },
    });
    // The earning of a return can never be added on top (forced here: a cancelled booking is never returned).
    await db.query("update bookings set rental_status = 'returned' where id = $1", [b]);
    expect((await one('select public.record_host_earning($1) as r', [b])).r).toBe('duplicate');

    // And the other way round: a returned booking's earning stops a cancellation earning.
    const r = (await hold(car, at(56), at(57), 'earn-return@example.test')).booking_id;
    await pay(r);
    await db.query("update bookings set rental_status = 'returned' where id = $1", [r]);
    expect((await one('select public.record_host_earning($1) as r', [r])).r).toBe('recorded');
    await db.query("update bookings set status = 'cancelled' where id = $1", [r]);
    expect(await earn(r, 500)).toBe('duplicate');
    expect((await db.query('select 1 from host_ledger where booking_id = $1', [r])).rows).toHaveLength(1);
  });

  it('records nothing for an amount of 0 or for the business host', async () => {
    const b = (await hold(car, at(58), at(59), 'earn-zero@example.test')).booking_id;
    expect(await mark(b, 'renter', outcome('renter', 0, 0))).toBe(true);
    expect(await earn(b, 0)).toBe('skipped');
    const biz = (await hold(businessCar, at(58), at(59), 'earn-business@example.test')).booking_id;
    await pay(biz);
    const { rental_total_sen } = await one<{ rental_total_sen: number }>('select rental_total_sen from bookings where id = $1', [biz]);
    expect(await mark(biz, 'renter', outcome('renter', rental_total_sen / 2, rental_total_sen / 2))).toBe(true);
    expect(await earn(biz, 1000)).toBe('skipped');
    expect((await db.query('select 1 from host_ledger where booking_id = any($1)', [[b, biz]])).rows).toHaveLength(0);
    await expect(earn('00000000-0000-0000-0000-000000000000', 100)).rejects.toThrow(/NOT_FOUND/);
  });

  it('keeps both functions to the server', async () => {
    for (const fn of ['public.mark_booking_cancelled(uuid, text, jsonb, text, uuid)', 'public.record_cancellation_earning(uuid, int)']) {
      const p = await one(
        `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
                has_function_privilege('service_role', $1, 'execute') as service`,
        [fn],
      );
      expect(p, fn).toEqual({ anon: false, authed: false, service: true });
    }
  });
});

describe('request-first booking', () => {
  let listedCar: string;
  let requestCar: string;
  let businessCar: string;
  let hostUser: string;
  let renterA: string;
  let renterB: string;
  let admin: string;
  let r: RequestResult;

  const answer = async (bookingId: string, accept: boolean, actor: string | null) =>
    (await one<{ r: string }>('select public.respond_to_request($1, $2, $3) as r', [bookingId, accept, actor])).r;
  const lapse = async () => (await one<{ n: number }>('select public.lapse_requests() as n')).n;
  const state = (bookingId: string) =>
    one<{ status: string; approval_status: string; payment_status: string }>(
      'select status, approval_status, payment_status from bookings where id = $1',
      [bookingId],
    );
  const held = async (bookingId: string) => (await db.query('select 1 from occupancy where booking_id = $1', [bookingId])).rows.length > 0;
  const emails = async (bookingId: string) =>
    (
      await db.query<{ dedupe_key: string; to_email: string; template: string }>(
        'select dedupe_key, to_email, template from email_outbox where booking_id = $1 order by dedupe_key',
        [bookingId],
      )
    ).rows;
  const audits = async (bookingId: string, action: string) =>
    (await db.query('select actor_id, actor_role, metadata from audit_log where booking_id = $1 and action = $2', [bookingId, action])).rows;
  /** Moves a request's answer deadline, and the hold that ends with it, into the past. */
  const pastDeadline = async (bookingId: string) => {
    await db.query("update bookings set host_respond_by = now() - interval '1 minute', hold_expires_at = now() - interval '1 minute' where id = $1", [bookingId]);
    await db.query("update occupancy set expires_at = now() - interval '1 minute' where booking_id = $1", [bookingId]);
  };
  /** What reconcileExpiredHolds does with an expired hold that never had a checkout. */
  const releaseExpired = async (bookingId: string) =>
    (await one<{ r: boolean }>("select public.release_booking_hold($1, 'expired') as r", [bookingId])).r;
  const pay = async (bookingId: string) => {
    const bill = `bill_${bookingId}`;
    const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [bookingId, bill, total_sen]);
    return (await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, bill, bill, total_sen])).r;
  };

  beforeAll(async () => {
    listedCar = car;
    const model = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
    hostUser = await createUser(db, 'request-host@example.test');
    const host = await createHost(db, hostUser);
    requestCar = (
      await one<{ id: string }>(
        `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen, booking_mode)
         values ($1, $2, 'R-REQUEST', 'REG R-REQUEST', 'listed', 10000, 15000, 'request') returning id`,
        [model, host],
      )
    ).id;
    businessCar = (await one<{ id: string }>('select v.id from vehicles v join hosts h on h.id = v.host_id where h.is_business and v.model_id = $1', [model])).id;
    renterA = await createUser(db, 'a@example.test');
    renterB = await createUser(db, 'b@example.test');
    admin = await createUser(db, 'request-admin@example.test', true);
  });

  it('starts with 12 hours to answer and 12 to pay, each from 1 to 72, and every car instant', async () => {
    expect(await one('select host_response_hours, payment_window_hours from app_settings')).toEqual({ host_response_hours: 12, payment_window_hours: 12 });
    for (const sql of [
      'update app_settings set host_response_hours = 0',
      'update app_settings set host_response_hours = 73',
      'update app_settings set payment_window_hours = 0',
      'update app_settings set payment_window_hours = 73',
    ]) {
      await expect(db.query(sql)).rejects.toThrow(/check constraint/);
    }
    expect((await one<{ m: string }>('select booking_mode as m from vehicles where id = $1', [listedCar])).m).toBe('instant');
    await expect(db.query("update vehicles set booking_mode = 'auction' where id = $1", [listedCar])).rejects.toThrow(/check constraint/);
  });

  it('quotes the car\'s booking mode, and an instant hold needs no approval', async () => {
    const quote = async (v: string) => (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [v, at(20), at(22)])).q;
    expect((await quote(listedCar)).booking_mode).toBe('instant');
    expect((await quote(requestCar)).booking_mode).toBe('request');
    const instant = await hold(listedCar, at(64), at(65), 'instant@example.test');
    expect(await one('select approval_status, host_respond_by, pay_by from bookings where id = $1', [instant.booking_id])).toEqual({
      approval_status: 'not_required', host_respond_by: null, pay_by: null,
    });
  });

  it('holds the dates for a request without any payment', async () => {
    r = await request(requestCar, at(20), at(22), 'a@example.test', renterA);
    const b = await one('select status, approval_status, payment_status from bookings where id = $1', [r.booking_id]);
    expect(b).toEqual({ status: 'pending_payment', approval_status: 'pending', payment_status: 'unpaid' });
    await expect(request(requestCar, at(21), at(23), 'b@example.test', renterB)).rejects.toThrow(/UNAVAILABLE/);
  });

  it('stores a request as a hold is stored, holds the car until the answer is due, and tells the host', async () => {
    const b = await one(
      `select b.host_id, b.renter_id, b.cancellation_policy, b.total_sen, b.service_fee_sen, b.commission_sen, b.host_earnings_sen,
              b.deposit_status, b.quote ->> 'cancellation_terms' as terms, b.pay_by,
              b.host_respond_by = b.created_at + interval '12 hours' as twelve_hours,
              b.hold_expires_at = b.host_respond_by as hold_ends, o.kind, o.expires_at = b.host_respond_by as occupancy_ends
       from bookings b join occupancy o on o.booking_id = b.id where b.id = $1`,
      [r.booking_id],
    );
    expect(b).toEqual({
      host_id: r.quote.host_id, renter_id: renterA, cancellation_policy: r.quote.cancellation_policy, total_sen: r.quote.total_sen,
      service_fee_sen: r.quote.service_fee_sen, commission_sen: r.quote.commission_sen, host_earnings_sen: r.quote.host_earnings_sen,
      deposit_status: 'due', terms: '', pay_by: null, twelve_hours: true, hold_ends: true, kind: 'hold', occupancy_ends: true,
    });
    expect(r.hold_expires_at).toBe(r.host_respond_by);
    expect(await emails(r.booking_id)).toEqual([
      { dedupe_key: `host_request_received:${r.booking_id}`, to_email: 'host', template: 'host_request_received' },
    ]);
    expect(await audits(r.booking_id, 'request.created')).toMatchObject([{ actor_id: renterA, actor_role: 'renter' }]);
    // The host sees the request and when it must be answered.
    const seen = await asUser(db, hostUser, () => db.query('select approval_status, host_respond_by is not null as due, pay_by from host_bookings where id = $1', [r.booking_id]));
    expect(seen.rows).toEqual([{ approval_status: 'pending', due: true, pay_by: null }]);
  });

  it('refuses an instant hold on a request car and a request on an instant car', async () => {
    await expect(hold(requestCar, at(30), at(31))).rejects.toThrow(/REQUEST_ONLY/);
    await expect(request(listedCar, at(30), at(31))).rejects.toThrow(/INSTANT_ONLY/);
  });

  it('ends the answer deadline two hours before the lead time before pickup, and refuses a request with less than an hour left to answer', async () => {
    const near = (
      await one<{ r: RequestResult }>(
        `select public.create_vehicle_request($1, now() + interval '20 hours', now() + interval '21 hours', 'Aina Test', 'near@example.test', '0123456789', 'ms', null) as r`,
        [requestCar],
      )
    ).r;
    expect((await one<{ capped: boolean }>("select host_respond_by = starts_at - interval '14 hours' as capped from bookings where id = $1", [near.booking_id])).capped).toBe(true);
    await expect(
      db.query(
        `select public.create_vehicle_request($1, now() + interval '12 hours', now() + interval '36 hours', 'Aina Test', 'edge@example.test', '0123456789', 'ms', null)`,
        [requestCar],
      ),
    ).rejects.toThrow(/TOO_LATE_TO_REQUEST/);
  });

  it('takes a request only with at least an hour left to answer', async () => {
    // Lead time 12 hours: the answer is due 14 hours before pickup, so pickup 15 hours away leaves exactly an hour.
    await expect(
      db.query(
        `select public.create_vehicle_request($1, now() + interval '14 hours 59 minutes', now() + interval '16 hours', 'Aina Test', 'short@example.test', '0123456789', 'ms', null)`,
        [requestCar],
      ),
    ).rejects.toThrow(/TOO_LATE_TO_REQUEST/);
    expect((await one('select count(*)::int as n from bookings where customer_email = $1', ['short@example.test'])).n).toBe(0);
    const taken = (
      await one<{ r: RequestResult }>(
        `select public.create_vehicle_request($1, now() + interval '15 hours 1 minute', now() + interval '16 hours', 'Aina Test', 'enough@example.test', '0123456789', 'ms', null) as r`,
        [requestCar],
      )
    ).r;
    expect(
      await one(
        `select host_respond_by = starts_at - interval '14 hours' as capped, host_respond_by - created_at = interval '1 hour 1 minute' as left
         from bookings where id = $1`,
        [taken.booking_id],
      ),
    ).toEqual({ capped: true, left: true });
  });

  it('gives a renter accepted at the last moment of a capped request two hours to pay', async () => {
    const c = (
      await one<{ r: RequestResult }>(
        `select public.create_vehicle_request($1, now() + interval '26 hours', now() + interval '27 hours', 'Aina Test', 'last-moment@example.test', '0123456789', 'ms', null) as r`,
        [requestCar],
      )
    ).r;
    // Time moves on until the answer is due in a minute; pickup is still the lead time and two hours after that.
    await db.query(
      `update bookings set starts_at = now() + interval '14 hours 1 minute', ends_at = now() + interval '15 hours',
              host_respond_by = now() + interval '1 minute' where id = $1`,
      [c.booking_id],
    );
    expect(await answer(c.booking_id, true, hostUser)).toBe('accepted');
    expect(
      await one(
        `select pay_by = starts_at - interval '12 hours' as capped, pay_by - updated_at >= interval '2 hours' as two_hours
         from bookings where id = $1`,
        [c.booking_id],
      ),
    ).toEqual({ capped: true, two_hours: true });
  });

  it('refuses an accept that would leave no time to pay, when the lead time grew since the request', async () => {
    const g = (
      await one<{ r: RequestResult }>(
        `select public.create_vehicle_request($1, now() + interval '34 hours', now() + interval '35 hours', 'Aina Test', 'grown@example.test', '0123456789', 'ms', null) as r`,
        [requestCar],
      )
    ).r;
    await db.query('update app_settings set lead_time_hours = 35');
    try {
      expect(await answer(g.booking_id, true, hostUser)).toBe('too_late');
    } finally {
      await db.query('update app_settings set lead_time_hours = 12');
    }
    expect(await one('select approval_status, pay_by from bookings where id = $1', [g.booking_id])).toEqual({ approval_status: 'pending', pay_by: null });
    expect(await held(g.booking_id)).toBe(true);
  });

  it('counts requests with holds towards the two an email may have waiting', async () => {
    await hold(listedCar, at(60), at(61), 'busy@example.test');
    await request(requestCar, at(60), at(61), 'busy@example.test');
    await expect(request(requestCar, at(62), at(63), 'busy@example.test')).rejects.toThrow(/TOO_MANY_HOLDS/);
  });

  it('gives the renter a payment window when the host accepts, once', async () => {
    expect((await one('select public.respond_to_request($1, true, $2) as r', [r.booking_id, hostUser])).r).toBe('accepted');
    expect((await one('select public.respond_to_request($1, true, $2) as r', [r.booking_id, hostUser])).r).toBe('too_late');
    const b = await one('select approval_status, pay_by > now() as open, hold_expires_at = pay_by as same from bookings where id = $1', [r.booking_id]);
    expect(b).toEqual({ approval_status: 'accepted', open: true, same: true });
    expect(
      await one(
        `select b.pay_by = least(b.updated_at + interval '12 hours', b.starts_at - interval '12 hours') as window, o.expires_at = b.pay_by as held_to
         from bookings b join occupancy o on o.booking_id = b.id where b.id = $1`,
        [r.booking_id],
      ),
    ).toEqual({ window: true, held_to: true });
    expect(await answer(r.booking_id, false, hostUser)).toBe('too_late');
    expect((await state(r.booking_id)).approval_status).toBe('accepted');
    expect((await emails(r.booking_id)).map((e) => [e.dedupe_key, e.to_email])).toContainEqual([`request_accepted:${r.booking_id}`, 'a@example.test']);
    expect(await audits(r.booking_id, 'request.accepted')).toMatchObject([{ actor_id: hostUser, actor_role: 'host' }]);
  });

  it('lets only the car\'s host or an admin answer', async () => {
    const q = await request(requestCar, at(70), at(71), 'answer@example.test');
    const stranger = await createUser(db, 'request-stranger@example.test');
    const otherHost = (await one<{ u: string }>('select h.user_id as u from hosts h join vehicles v on v.host_id = h.id where v.id = $1', [listedCar])).u;
    for (const actor of [stranger, otherHost, renterA, null]) {
      await expect(answer(q.booking_id, true, actor)).rejects.toThrow(/NOT_ALLOWED/);
    }
    expect((await state(q.booking_id)).approval_status).toBe('pending');
    expect(await answer(q.booking_id, false, admin)).toBe('declined');
    expect(await audits(q.booking_id, 'request.declined')).toMatchObject([{ actor_id: admin, actor_role: 'admin' }]);
  });

  it('frees a declined request\'s dates at once for another renter', async () => {
    const d = await request(requestCar, at(80), at(82), 'declined@example.test');
    expect(await answer(d.booking_id, false, hostUser)).toBe('declined');
    expect(await state(d.booking_id)).toEqual({ status: 'expired', approval_status: 'declined', payment_status: 'unpaid' });
    expect(await held(d.booking_id)).toBe(false);
    expect((await emails(d.booking_id)).map((e) => [e.dedupe_key, e.to_email])).toContainEqual([`request_declined:${d.booking_id}`, 'declined@example.test']);
    // Straight after the decline, with no scheduled task in between.
    expect((await request(requestCar, at(80), at(82), 'after-decline@example.test')).booking_id).toBeTruthy();
    expect(await answer(d.booking_id, true, hostUser)).toBe('too_late');
  });

  it('leaves a declined request that has a checkout to the hold expiry, which closes the checkout first', async () => {
    const d = await request(requestCar, at(84), at(85), 'declined-checkout@example.test');
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, 100, 'open')", [d.booking_id, `bill_${d.booking_id}`]);
    expect(await answer(d.booking_id, false, hostUser)).toBe('declined');
    expect(await state(d.booking_id)).toEqual({ status: 'pending_payment', approval_status: 'declined', payment_status: 'unpaid' });
    // The hold is due now, so reconcileExpiredHolds takes it on its next run.
    expect((await one<{ due: boolean }>("select expires_at <= now() as due from occupancy where booking_id = $1 and kind = 'hold'", [d.booking_id])).due).toBe(true);
    expect(await releaseExpired(d.booking_id)).toBe(true);
    expect(await state(d.booking_id)).toEqual({ status: 'expired', approval_status: 'declined', payment_status: 'unpaid' });
  });

  it('lapses an unanswered request and refuses a late answer', async () => {
    const late = await request(requestCar, at(90), at(91), 'late@example.test');
    await db.query("update bookings set host_respond_by = now() - interval '1 minute' where id = $1", [late.booking_id]);
    expect((await one('select public.lapse_requests() as n')).n).toBe(1);
    expect((await one('select public.respond_to_request($1, true, $2) as r', [late.booking_id, hostUser])).r).toBe('too_late');
    expect(await state(late.booking_id)).toEqual({ status: 'expired', approval_status: 'lapsed', payment_status: 'unpaid' });
    expect(await held(late.booking_id)).toBe(false);
    expect((await emails(late.booking_id)).map((e) => [e.dedupe_key, e.to_email])).toEqual([
      [`host_request_lapsed:${late.booking_id}`, 'host'],
      [`host_request_received:${late.booking_id}`, 'host'],
      [`request_lapsed:${late.booking_id}`, 'late@example.test'],
    ]);
    expect(await audits(late.booking_id, 'request.lapsed')).toMatchObject([{ actor_role: 'system' }]);
    expect(await lapse()).toBe(0);
  });

  it('ends an unanswered request as lapsed when the hold expiry runs first', async () => {
    const x = await request(requestCar, at(100), at(101), 'expiry-first@example.test');
    await pastDeadline(x.booking_id);
    expect(await releaseExpired(x.booking_id)).toBe(true);
    expect(await lapse()).toBe(1);
    expect(await state(x.booking_id)).toEqual({ status: 'expired', approval_status: 'lapsed', payment_status: 'unpaid' });
    expect((await emails(x.booking_id)).map((e) => e.template)).toEqual(['host_request_lapsed', 'host_request_received', 'request_lapsed']);
  });

  it('ends an unanswered request as lapsed when the lapse runs first, and frees the dates', async () => {
    const y = await request(requestCar, at(102), at(103), 'lapse-first@example.test');
    await pastDeadline(y.booking_id);
    expect(await lapse()).toBe(1);
    expect(await releaseExpired(y.booking_id)).toBe(false);
    expect(await state(y.booking_id)).toEqual({ status: 'expired', approval_status: 'lapsed', payment_status: 'unpaid' });
    expect(await held(y.booking_id)).toBe(false);
    expect((await request(requestCar, at(102), at(103), 'after-lapse@example.test')).booking_id).toBeTruthy();
  });

  it('releases an accepted request not paid by pay_by like any unpaid hold, and keeps it accepted', async () => {
    const a = await request(requestCar, at(110), at(111), 'unpaid@example.test');
    expect(await answer(a.booking_id, true, hostUser)).toBe('accepted');
    await db.query("update bookings set pay_by = now() - interval '1 minute', hold_expires_at = now() - interval '1 minute' where id = $1", [a.booking_id]);
    await db.query("update occupancy set expires_at = now() - interval '1 minute' where booking_id = $1", [a.booking_id]);
    // reconcileExpiredHolds picks up every hold past its time.
    expect((await db.query("select 1 from occupancy where booking_id = $1 and kind = 'hold' and expires_at < now()", [a.booking_id])).rows).toHaveLength(1);
    expect(await lapse()).toBe(0);
    expect(await releaseExpired(a.booking_id)).toBe(true);
    expect(await state(a.booking_id)).toEqual({ status: 'expired', approval_status: 'accepted', payment_status: 'unpaid' });
    expect((await request(requestCar, at(110), at(111), 'after-unpaid@example.test')).booking_id).toBeTruthy();
  });

  it('never confirms a payment for a request the host has not accepted', async () => {
    const pending = (await request(requestCar, at(120), at(121), 'pay-pending@example.test')).booking_id;
    const declined = (await request(requestCar, at(122), at(123), 'pay-declined@example.test')).booking_id;
    expect(await answer(declined, false, hostUser)).toBe('declined');
    const lapsed = (await request(requestCar, at(124), at(125), 'pay-lapsed@example.test')).booking_id;
    await pastDeadline(lapsed);
    expect(await lapse()).toBe(1);

    for (const id of [pending, declined, lapsed]) {
      expect(await pay(id), id).toBe('needs_attention');
      expect(await one('select status, payment_status, attention_reason from bookings where id = $1', [id])).toEqual({
        status: 'expired', payment_status: 'needs_attention', attention_reason: 'request_not_accepted',
      });
      expect((await emails(id)).map((e) => e.template)).toContain('admin_payment_attention');
    }
    // The pending request's hold is released (nothing else would free it); the others did not take the car back.
    expect(await held(pending)).toBe(false);
    expect(await held(declined)).toBe(false);
    expect(await held(lapsed)).toBe(false);
    expect(await one("select payment_status from bookings where id = $1", [pending])).toEqual({ payment_status: 'needs_attention' });
    expect(await one("select status from payments where booking_id = $1", [pending])).toEqual({ status: 'succeeded' });
    expect((await request(requestCar, at(120), at(121), 'after-flagged@example.test')).booking_id).toBeTruthy();
  });

  it('keeps an accepted request\'s hold when the host accepts between the expiry\'s listing and its release', async () => {
    const raced = (await request(requestCar, at(140), at(141), 'raced@example.test')).booking_id;
    // The expiry lists the hold as past its time (its clock is a little ahead of the database's)...
    await db.query("update occupancy set expires_at = now() - interval '1 second' where booking_id = $1", [raced]);
    const listed = await db.query("select booking_id from occupancy where kind = 'hold' and expires_at < now() and booking_id = $1", [raced]);
    expect(listed.rows).toHaveLength(1);
    // ...the host accepts, which extends the hold to the payment window...
    expect(await answer(raced, true, hostUser)).toBe('accepted');
    // ...and the release that follows leaves it alone.
    expect((await one<{ r: boolean }>("select public.release_hold_if_due($1, 'expired') as r", [raced])).r).toBe(false);
    expect(await state(raced)).toEqual({ status: 'pending_payment', approval_status: 'accepted', payment_status: 'unpaid' });
    expect(await one("select kind, expires_at > now() as open from occupancy where booking_id = $1", [raced])).toEqual({ kind: 'hold', open: true });
  });

  it('releases a hold that is still due, and nothing for a booking with no hold or no booking', async () => {
    const due = (await request(requestCar, at(142), at(143), 'still-due@example.test')).booking_id;
    await pastDeadline(due);
    expect((await one<{ r: boolean }>("select public.release_hold_if_due($1, 'expired') as r", [due])).r).toBe(true);
    expect(await state(due)).toEqual({ status: 'expired', approval_status: 'pending', payment_status: 'unpaid' });
    expect(await held(due)).toBe(false);
    expect((await one<{ r: boolean }>("select public.release_hold_if_due($1, 'expired') as r", [due])).r).toBe(false);
    expect((await one<{ r: boolean }>("select public.release_hold_if_due(gen_random_uuid(), 'expired') as r")).r).toBe(false);
    // A hold not yet due is kept.
    const open = (await request(requestCar, at(144), at(145), 'not-due@example.test')).booking_id;
    expect((await one<{ r: boolean }>("select public.release_hold_if_due($1, 'expired') as r", [open])).r).toBe(false);
    expect(await held(open)).toBe(true);
  });

  it('confirms a payment for an accepted request inside its window', async () => {
    const ok = (await request(requestCar, at(126), at(127), 'pay-accepted@example.test')).booking_id;
    expect(await answer(ok, true, hostUser)).toBe('accepted');
    expect(await pay(ok)).toBe('paid');
    expect(await state(ok)).toEqual({ status: 'confirmed', approval_status: 'accepted', payment_status: 'paid' });
    expect(await one('select kind, expires_at from occupancy where booking_id = $1', [ok])).toEqual({ kind: 'booking', expires_at: null });
  });

  it('lets the business\'s own cars take requests too', async () => {
    await db.query("update vehicles set booking_mode = 'request' where id = $1", [businessCar]);
    const b = await request(businessCar, at(130), at(131), 'business-request@example.test');
    expect((await emails(b.booking_id)).map((e) => [e.template, e.to_email])).toEqual([['host_request_received', 'host']]);
    expect(await answer(b.booking_id, true, admin)).toBe('accepted');
    await db.query("update vehicles set booking_mode = 'instant' where id = $1", [businessCar]);
  });

  it('keeps the new functions to the server', async () => {
    for (const fn of [
      'public.create_vehicle_request(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text)',
      'public.place_vehicle_booking(uuid, timestamptz, timestamptz, text, text, text, text, uuid, text, text)',
      'public.respond_to_request(uuid, boolean, uuid)',
      'public.lapse_requests()',
      'public.release_hold_if_due(uuid, text)',
    ]) {
      const p = await one(
        `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed,
                has_function_privilege('service_role', $1, 'execute') as service`,
        [fn],
      );
      expect(p, fn).toEqual({ anon: false, authed: false, service: true });
    }
  });
});
