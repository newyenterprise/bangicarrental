import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { Quote } from '@/lib/types';
import { applyMigrations, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let serena: string;
let serenaUnit: string;
let hostA: string;
let listedCar: string;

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
  serena = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  serenaUnit = (await one<{ id: string }>('select id from vehicles where model_id = $1', [serena])).id;
  // A community host with no commission rate of its own and one listed car.
  const userA = await createUser(db, 'money-a@example.test');
  hostA = await createHost(db, userA);
  listedCar = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'A-LISTED', 'REG A-LISTED', 'listed', 12000, 20000) returning id`,
      [serena, hostA],
    )
  ).id;
  await db.query('update app_settings set community_bookings_enabled = true');
});

describe('fees in the quote', () => {
  it('starts with a 5% service fee, a 10% commission and a 48-hour deposit release', async () => {
    const s = await one<{ renter_fee_pct: number; host_commission_pct: number; deposit_release_hours: number }>(
      'select renter_fee_pct::float8 as renter_fee_pct, host_commission_pct::float8 as host_commission_pct, deposit_release_hours from app_settings',
    );
    expect(s).toEqual({ renter_fee_pct: 5, host_commission_pct: 10, deposit_release_hours: 48 });
  });

  it('refuses settings outside their limits', async () => {
    for (const sql of [
      'update app_settings set renter_fee_pct = 30.01',
      'update app_settings set renter_fee_pct = -1',
      'update app_settings set host_commission_pct = 50.01',
      'update app_settings set host_commission_pct = -1',
      'update app_settings set deposit_release_hours = 721',
      'update app_settings set deposit_release_hours = -1',
    ]) {
      await expect(db.query(sql)).rejects.toThrow(/check constraint/);
    }
  });

  it('adds the service fee and the deposit to the total, and works out the host share', async () => {
    // listedCar: 12000 sen a day, 20000 deposit, community host with no rate of its own
    const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
    expect(q).toMatchObject({ rental_total_sen: 24000, service_fee_pct: 5, service_fee_sen: 1200, commission_pct: 10, commission_sen: 2400, host_earnings_sen: 21600, deposit_sen: 20000, total_sen: 45200, deposit_online: true });
  });

  it('charges the business host no commission but still charges the renter the service fee', async () => {
    const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [serenaUnit, at(3), at(4)])).q;
    expect(q).toMatchObject({ rental_total_sen: 35000, service_fee_sen: 1750, commission_sen: 0, host_earnings_sen: 35000, total_sen: 86750 });
  });

  it('uses a host\'s own commission rate when it has one', async () => {
    await db.query('update hosts set commission_pct = 15 where id = $1', [hostA]);
    try {
      const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
      expect(q).toMatchObject({ commission_pct: 15, commission_sen: 3600, host_earnings_sen: 20400 });
    } finally {
      await db.query('update hosts set commission_pct = null where id = $1', [hostA]);
    }
  });

  it('rounds a fee to the nearest sen', async () => {
    await db.query('update vehicles set daily_rate_sen = 12345 where id = $1', [listedCar]); // 5% = 617.25
    try {
      const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(4)])).q;
      expect(q.service_fee_sen).toBe(617);
      // 10% = 1234.5, which rounds up
      expect(q).toMatchObject({ commission_sen: 1235, host_earnings_sen: 11110, total_sen: 12345 + 617 + 20000 });
    } finally {
      await db.query('update vehicles set daily_rate_sen = 12000 where id = $1', [listedCar]);
    }
  });

  it('stores the quoted amounts on the booking, and later changes to the settings do not touch it', async () => {
    const h = await hold(listedCar, at(8), at(10));
    await db.query('update app_settings set renter_fee_pct = 9, host_commission_pct = 20');
    try {
      const b = await one('select service_fee_sen, commission_sen, host_earnings_sen, total_sen, deposit_online from bookings where id = $1', [h.booking_id]);
      expect(b).toEqual({ service_fee_sen: 1200, commission_sen: 2400, host_earnings_sen: 21600, total_sen: 45200, deposit_online: true });
      const pcts = await one('select service_fee_pct::float8 as service_fee_pct, commission_pct::float8 as commission_pct, deposit_status from bookings where id = $1', [h.booking_id]);
      expect(pcts).toEqual({ service_fee_pct: 5, commission_pct: 10, deposit_status: 'due' });
      // The booking's copy of the quote carries the same amounts.
      expect(h.quote).toMatchObject({ service_fee_sen: 1200, total_sen: 45200, deposit_online: true });
    } finally {
      await db.query('update app_settings set renter_fee_pct = 5, host_commission_pct = 10');
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    }
  });

  it('marks no deposit as due when the car asks for none', async () => {
    await db.query('update vehicles set deposit_sen = 0 where id = $1', [listedCar]);
    try {
      const h = await hold(listedCar, at(12), at(13), 'nodeposit@example.test');
      const b = await one('select deposit_status, total_sen from bookings where id = $1', [h.booking_id]);
      expect(b).toEqual({ deposit_status: 'not_required', total_sen: 12000 + 600 });
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    } finally {
      await db.query('update vehicles set deposit_sen = 20000 where id = $1', [listedCar]);
    }
  });

  it('refuses a negative amount on a booking', async () => {
    const h = await hold(listedCar, at(15), at(16), 'negative@example.test');
    try {
      for (const column of ['service_fee_sen', 'commission_sen', 'host_earnings_sen', 'total_sen']) {
        await expect(db.query(`update bookings set ${column} = -1 where id = $1`, [h.booking_id])).rejects.toThrow(/check constraint/);
      }
    } finally {
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    }
  });
});

describe('charging the total', () => {
  // A verified payment of `amount` for the hold, as the webhook records it.
  const pay = async (h: HoldResult, amount: number) =>
    (
      await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [
        h.booking_id, `cs_${h.reference}`, `pi_${h.reference}`, amount,
      ])
    ).r;
  let h2: HoldResult;
  // A booking as it looked before this release: the renter paid the rental
  // alone and the deposit was taken in person.
  let oldBooking: HoldResult;

  beforeAll(async () => {
    oldBooking = await hold(serenaUnit, at(3), at(4), 'old@example.test');
    await db.query(
      'update bookings set total_sen = rental_total_sen, deposit_online = false, service_fee_sen = 0, service_fee_pct = 0 where id = $1',
      [oldBooking.booking_id],
    );
  });

  it('confirms only when the amount paid is the total, and marks the deposit collected', async () => {
    const h = await hold(listedCar, at(12), at(14)); // total 45200
    expect(await pay(h, 24000)).toBe('needs_attention'); // the rental alone is not enough
    expect(await one('select attention_reason from bookings where id = $1', [h.booking_id])).toEqual({ attention_reason: 'amount_mismatch' });
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h.booking_id])).rows).toHaveLength(0);
    h2 = await hold(listedCar, at(16), at(18));
    expect(await pay(h2, 45200)).toBe('paid');
    const b = await one('select deposit_status, payment_status from bookings where id = $1', [h2.booking_id]);
    expect(b).toEqual({ deposit_status: 'collected', payment_status: 'paid' });
    const d = await db.query('select kind, amount_sen, method from deposit_transactions where booking_id = $1', [h2.booking_id]);
    expect(d.rows).toEqual([{ kind: 'collected', amount_sen: 20000, method: 'online' }]);
  });

  it('records the deposit once when the payment is replayed', async () => {
    expect(await pay(h2, 45200)).toBe('already_paid');
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h2.booking_id])).rows).toHaveLength(1);
  });

  it('still confirms a booking made before this release for its rental amount', async () => {
    // oldBooking: pending_payment, total_sen = rental_total_sen = 35000, deposit_online false, deposit_sen 50000
    expect(await pay(oldBooking, 35000)).toBe('paid');
    expect((await one<{ deposit_status: string }>('select deposit_status from bookings where id = $1', [oldBooking.booking_id])).deposit_status).toBe('due');
    expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [oldBooking.booking_id])).rows).toHaveLength(0);
  });

  it('records no deposit when the car asks for none', async () => {
    await db.query('update vehicles set deposit_sen = 0 where id = $1', [listedCar]);
    try {
      const h = await hold(listedCar, at(20), at(21), 'nodeposit-paid@example.test'); // 12000 + 600
      expect(await pay(h, 12600)).toBe('paid');
      expect(await one('select deposit_status from bookings where id = $1', [h.booking_id])).toEqual({ deposit_status: 'not_required' });
      expect((await db.query('select 1 from deposit_transactions where booking_id = $1', [h.booking_id])).rows).toHaveLength(0);
    } finally {
      await db.query('update vehicles set deposit_sen = 20000 where id = $1', [listedCar]);
    }
  });
});

describe('fees backfill', () => {
  it('gives every existing booking its rental as the total and as the host\'s earnings, and nothing else', async () => {
    const BEFORE = '20261204000100';
    const old = await createTestDb({ before: BEFORE });
    const model = (await old.query<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).rows[0].id;
    const vehicle = (await old.query<{ id: string }>('select id from vehicles where model_id = $1', [model])).rows[0].id;
    const { rows } = await old.query<{ id: string }>(
      `insert into bookings (reference, customer_name, customer_email, customer_phone, model_id, vehicle_id,
         starts_at, ends_at, status, payment_status, days, daily_rate_sen, rental_total_sen, deposit_sen)
       values ('BCR-OLD001', 'Aina Test', 'aina@example.test', '0123456789', $1, $2, $3, $4, 'confirmed', 'paid', 2, 35000, 70000, 50000)
       returning id`,
      [model, vehicle, at(3), at(5)],
    );

    await applyMigrations(old, { from: BEFORE });

    const b = (
      await old.query(
        `select total_sen, host_earnings_sen, service_fee_sen, commission_sen, deposit_online,
                service_fee_pct::float8 as service_fee_pct, commission_pct::float8 as commission_pct
         from bookings where id = $1`,
        [rows[0].id],
      )
    ).rows[0];
    expect(b).toEqual({
      total_sen: 70000, host_earnings_sen: 70000, service_fee_sen: 0, commission_sen: 0, deposit_online: false,
      service_fee_pct: 0, commission_pct: 0,
    });
    await old.close();
  });
});
