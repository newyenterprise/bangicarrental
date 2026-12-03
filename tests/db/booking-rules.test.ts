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
