import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { Quote } from '@/lib/types';
import { createHost, createTestDb, createUser } from './harness';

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
