import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { Quote } from '@/lib/types';
import { asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let hostUser: string;
let kliaCar: string;
let plainCar: string;
let requestCar: string;

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();
const hoursBefore = (iso: string, h: number) => new Date(new Date(iso).getTime() - h * 3_600_000).toISOString();

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

type TripQuote = Quote & { trip: Record<string, unknown>; pickup_fee_sen: number; return_fee_sen: number; delivery_fee_sen: number };
type BookResult = { booking_id: string; reference: string; hold_expires_at: string; quote: TripQuote; host_respond_by: string | null };

const kliaThenAddress = (start: string) => ({
  pickup: { place: 'klia_t1' },
  return: { place: 'address', address: '1 Jalan Rumah, Kajang', place_id: 'pl_kajang', distance_m: 12_001 },
  flight_number: ' mh 123 ',
  flight_arrives_at: hoursBefore(start, 1),
});

const quoteTrip = async (car: string, start: string, end: string, trip: unknown) =>
  (await one<{ q: TripQuote }>('select public.quote_trip($1,$2,$3,null,$4) as q', [car, start, end, trip === null ? null : JSON.stringify(trip)])).q;

async function book(
  car: string,
  start: string,
  end: string,
  trip: unknown,
  expected: number | null,
  { email = 'trip@example.test', mode = 'instant' }: { email?: string; mode?: string } = {},
) {
  return (
    await one<{ r: BookResult }>('select public.book_vehicle($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as r', [
      car, start, end, 'Aina Test', email, '0123456789', 'en', null, '', mode, trip === null ? null : JSON.stringify(trip), expected,
    ])
  ).r;
}

beforeAll(async () => {
  db = await createTestDb();
  const model = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  hostUser = await createUser(db, 'trip-host@example.test');
  const host = await createHost(db, hostUser);
  const addCar = async (label: string, extra: string, mode = 'instant') =>
    (
      await one<{ id: string }>(
        `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen, booking_mode,
                               klia_enabled, klia_fee_sen, delivery_enabled, delivery_base_fee_sen, delivery_per_km_sen, delivery_max_km)
         values ($1, $2, $3, $4, 'listed', 12000, 20000, $5, ${extra}) returning id`,
        [model, host, label, `REG ${label}`, mode],
      )
    ).id;
  kliaCar = await addCar('T-KLIA', 'true, 5000, true, 1000, 150, 50');
  plainCar = await addCar('T-PLAIN', 'false, 0, false, 0, 0, 0');
  requestCar = await addCar('T-REQUEST', 'true, 5000, true, 1000, 150, 50', 'request');
  await db.query('update app_settings set community_bookings_enabled = true where id = 1');
});

describe('quote_trip', () => {
  it('adds a KLIA pickup and an address return to the total and the host earnings, and not to the service fee', async () => {
    const plain = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [kliaCar, at(10), at(12)])).q;
    const q = await quoteTrip(kliaCar, at(10), at(12), kliaThenAddress(at(10)));
    expect(q.pickup_fee_sen).toBe(5000);
    expect(q.return_fee_sen).toBe(1000 + 13 * 150);
    expect(q.delivery_fee_sen).toBe(5000 + 2950);
    expect(q.total_sen).toBe(plain.total_sen + 5000 + 2950);
    expect(q.host_earnings_sen).toBe(plain.host_earnings_sen + 5000 + 2950);
    expect(q.service_fee_sen).toBe(plain.service_fee_sen);
    expect(q.commission_sen).toBe(plain.commission_sen);
    expect(q.trip).toMatchObject({
      pickup: { place: 'klia_t1' },
      return: { place: 'address', address: '1 Jalan Rumah, Kajang', place_id: 'pl_kajang', distance_m: 12_001 },
      flight_number: 'MH123',
    });
    expect(new Date(q.trip.flight_arrives_at as string).toISOString()).toBe(hoursBefore(at(10), 1));
  });

  it('quotes a null trip as the host trip, at the price quote_vehicle gives', async () => {
    const plain = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [plainCar, at(10), at(12)])).q;
    const q = await quoteTrip(plainCar, at(10), at(12), null);
    expect(q.trip).toEqual({ pickup: { place: 'host' }, return: { place: 'host' } });
    expect(q).toMatchObject({ pickup_fee_sen: 0, return_fee_sen: 0, delivery_fee_sen: 0, total_sen: plain.total_sen, host_earnings_sen: plain.host_earnings_sen });
  });

  it('refuses KLIA on a car with KLIA off, and an address past the car\'s distance', async () => {
    await expect(quoteTrip(plainCar, at(10), at(12), kliaThenAddress(at(10)))).rejects.toThrow(/KLIA_UNAVAILABLE/);
    const far = { pickup: { place: 'address', address: 'Far', place_id: 'pl_far', distance_m: 50_001 }, return: { place: 'host' } };
    await expect(quoteTrip(kliaCar, at(10), at(12), far)).rejects.toThrow(/TOO_FAR/);
    await expect(quoteTrip(kliaCar, at(10), at(12), { ...far, pickup: { ...far.pickup, distance_m: 50_000 } })).resolves.toMatchObject({ pickup_fee_sen: 1000 + 50 * 150 });
  });

  it('applies a lowered cap at once', async () => {
    await db.query('update app_settings set klia_fee_cap_sen = 4000 where id = 1');
    try {
      expect((await quoteTrip(kliaCar, at(10), at(12), kliaThenAddress(at(10)))).pickup_fee_sen).toBe(4000);
    } finally {
      await db.query('update app_settings set klia_fee_cap_sen = 8000 where id = 1');
    }
  });

  it('refuses a KLIA pickup without a flight, an arrival outside the 12 hours, and a malformed trip', async () => {
    const trip = kliaThenAddress(at(10));
    await expect(quoteTrip(kliaCar, at(10), at(12), { ...trip, flight_number: undefined })).rejects.toThrow(/FLIGHT_REQUIRED/);
    await expect(quoteTrip(kliaCar, at(10), at(12), { ...trip, flight_arrives_at: hoursBefore(at(10), 12.02) })).rejects.toThrow(/FLIGHT_TIME/);
    await expect(quoteTrip(kliaCar, at(10), at(12), { ...trip, flight_arrives_at: hoursBefore(at(10), -0.02) })).rejects.toThrow(/FLIGHT_TIME/);
    await expect(quoteTrip(kliaCar, at(10), at(12), { ...trip, return: { place: 'address', address: 'x', distance_m: 10 } })).rejects.toThrow(/INVALID_TRIP/);
    await expect(quoteTrip(kliaCar, at(10), at(12), { pickup: { place: 'moon' }, return: { place: 'host' } })).rejects.toThrow(/INVALID_TRIP/);
  });
});

describe('trip_fees', () => {
  it('gives the fee of each direction', async () => {
    const f = await one<{ f: unknown }>('select public.trip_fees($1,$2,$3) as f', [kliaCar, JSON.stringify(kliaThenAddress(at(10))), at(10)]);
    expect(f.f).toEqual({ pickup_fee_sen: 5000, return_fee_sen: 2950 });
  });
});

describe('book_vehicle', () => {
  it('stores both places and their fees when the renter was shown the total', async () => {
    const trip = kliaThenAddress(at(14));
    const q = await quoteTrip(kliaCar, at(14), at(16), trip);
    const r = await book(kliaCar, at(14), at(16), trip, q.total_sen);
    expect(r.host_respond_by).toBeNull();
    expect(r.quote.total_sen).toBe(q.total_sen);
    const b = await one(
      `select pickup_place, return_place, pickup_address, pickup_place_id, pickup_distance_m, return_address, return_place_id, return_distance_m,
              pickup_fee_sen, return_fee_sen, flight_number, flight_arrives_at = $2::timestamptz as arrival, return_flight_number,
              total_sen, host_earnings_sen, approval_status
       from bookings where id = $1`,
      [r.booking_id, trip.flight_arrives_at],
    );
    expect(b).toEqual({
      pickup_place: 'klia_t1', return_place: 'address', pickup_address: null, pickup_place_id: null, pickup_distance_m: null,
      return_address: '1 Jalan Rumah, Kajang', return_place_id: 'pl_kajang', return_distance_m: 12_001,
      pickup_fee_sen: 5000, return_fee_sen: 2950, flight_number: 'MH123', arrival: true, return_flight_number: null,
      total_sen: q.total_sen, host_earnings_sen: q.host_earnings_sen, approval_status: 'not_required',
    });
  });

  it('refuses PRICE_CHANGED when the total differs from the one shown, and stores nothing', async () => {
    const trip = kliaThenAddress(at(18));
    const q = await quoteTrip(kliaCar, at(18), at(20), trip);
    await expect(book(kliaCar, at(18), at(20), trip, q.total_sen - 500, { email: 'drift@example.test' })).rejects.toThrow(/PRICE_CHANGED/);
    expect((await one<{ n: number }>("select count(*)::int as n from bookings where customer_email = 'drift@example.test'")).n).toBe(0);
    expect((await one<{ n: number }>('select count(*)::int as n from occupancy where vehicle_id = $1 and period && tstzrange($2, $3)', [kliaCar, at(18), at(20)])).n).toBe(0);
  });

  it('refuses PRICE_CHANGED when no total shown is given, and stores nothing', async () => {
    const trip = kliaThenAddress(at(18));
    await expect(book(kliaCar, at(18), at(20), trip, null, { email: 'no-total@example.test' })).rejects.toThrow(/PRICE_CHANGED/);
    await expect(book(plainCar, at(18), at(20), null, null, { email: 'no-total@example.test' })).rejects.toThrow(/PRICE_CHANGED/);
    expect((await one<{ n: number }>("select count(*)::int as n from bookings where customer_email = 'no-total@example.test'")).n).toBe(0);
  });

  it('refuses KLIA on a car with KLIA off', async () => {
    await expect(book(plainCar, at(14), at(16), kliaThenAddress(at(14)), null)).rejects.toThrow(/KLIA_UNAVAILABLE/);
  });

  it('queues the host\'s email and audits a request, as create_vehicle_request does', async () => {
    const trip = { pickup: { place: 'host' }, return: { place: 'klia_t2' }, return_flight_number: 'ak 52' };
    const q = await quoteTrip(requestCar, at(14), at(16), trip);
    const r = await book(requestCar, at(14), at(16), trip, q.total_sen, { email: 'request-trip@example.test', mode: 'request' });
    expect(r.host_respond_by).not.toBeNull();
    expect(
      (await db.query('select dedupe_key, to_email, template from email_outbox where booking_id = $1', [r.booking_id])).rows,
    ).toEqual([{ dedupe_key: `host_request_received:${r.booking_id}`, to_email: 'host', template: 'host_request_received' }]);
    expect((await db.query("select actor_role from audit_log where booking_id = $1 and action = 'request.created'", [r.booking_id])).rows).toEqual([
      { actor_role: 'renter' },
    ]);
    expect(await one('select approval_status, return_place, return_fee_sen, return_flight_number from bookings where id = $1', [r.booking_id])).toEqual({
      approval_status: 'pending', return_place: 'klia_t2', return_fee_sen: 5000, return_flight_number: 'AK52',
    });
  });

  it('cannot be run by visitors or signed-in users', async () => {
    for (const user of [null, hostUser]) {
      await expect(
        asUser(db, user, () => db.query('select public.book_vehicle($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [
          kliaCar, at(24), at(25), 'X', 'x@example.test', '0123456789', 'ms', null, '', 'instant', null, null,
        ])),
      ).rejects.toThrow(/permission denied/);
      for (const sql of ['select public.quote_trip($1, now(), now(), null, null)', "select public.trip_fees($1, '{}'::jsonb, now())"]) {
        await expect(asUser(db, user, () => db.query(sql, [kliaCar]))).rejects.toThrow(/permission denied/);
      }
    }
  });
});

describe('the old booking functions', () => {
  it('still hold a car, at the host both ways with no fees', async () => {
    const r = (
      await one<{ r: { booking_id: string } }>('select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r', [
        kliaCar, at(26), at(27), 'Old Image', 'old@example.test', '0123456789', 'ms', null,
      ])
    ).r;
    expect(await one('select pickup_place, return_place, pickup_fee_sen, return_fee_sen, flight_number from bookings where id = $1', [r.booking_id])).toEqual({
      pickup_place: 'host', return_place: 'host', pickup_fee_sen: 0, return_fee_sen: 0, flight_number: null,
    });
  });
});

describe('host_bookings', () => {
  it('shows the places and distances at once, and the address only once the booking is confirmed', async () => {
    const trip = {
      pickup: { place: 'address', address: '9 Jalan Rahsia, Bangi', place_id: 'pl_bangi', distance_m: 4_200 },
      return: { place: 'host' },
    };
    const q = await quoteTrip(kliaCar, at(28), at(29), trip);
    const r = await book(kliaCar, at(28), at(29), trip, q.total_sen, { email: 'address@example.test' });
    const seen = async () =>
      (
        await asUser(db, hostUser, () =>
          db.query('select pickup_place, return_place, pickup_address, return_address, pickup_distance_m, pickup_fee_sen from host_bookings where id = $1', [r.booking_id]),
        )
      ).rows[0];
    expect(await seen()).toEqual({
      pickup_place: 'address', return_place: 'host', pickup_address: null, return_address: null, pickup_distance_m: 4_200, pickup_fee_sen: 1000 + 5 * 150,
    });

    const bill = `bill_${r.booking_id}`;
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [r.booking_id, bill, q.total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [r.booking_id, bill, bill, q.total_sen])).r).toBe('paid');
    expect(await seen()).toMatchObject({ pickup_address: '9 Jalan Rahsia, Bangi', return_address: null });
  });
});

describe('request_booking_refund', () => {
  it('accepts a rental refund up to the rental and both delivery fees, and refuses one sen more', async () => {
    const trip = kliaThenAddress(at(30));
    const q = await quoteTrip(kliaCar, at(30), at(31), trip);
    const r = await book(kliaCar, at(30), at(31), trip, q.total_sen, { email: 'refund-trip@example.test' });
    const bill = `bill_${r.booking_id}`;
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [r.booking_id, bill, q.total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [r.booking_id, bill, bill, q.total_sen])).r).toBe('paid');

    const cap = q.rental_total_sen + 5000 + 2950;
    const refund = (amount: number, key: string) =>
      db.query("select public.request_booking_refund($1, 'rental', $2, 'Cancelled', $3, null)", [r.booking_id, amount, key]);
    await expect(refund(cap + 1, `over-${r.booking_id}`)).rejects.toThrow(/EXCEEDS_PAID/);
    await refund(cap - 1, `most-${r.booking_id}`);
    await expect(refund(2, `last-over-${r.booking_id}`)).rejects.toThrow(/EXCEEDS_PAID/);
    await refund(1, `last-${r.booking_id}`);
    expect((await one<{ n: number }>("select sum(amount_sen)::int as n from refunds where booking_id = $1 and purpose = 'rental'", [r.booking_id])).n).toBe(cap);
  });
});

describe('sync_refund_totals', () => {
  it('keeps the payment partly refunded until the rental, both delivery fees and the service fee are all back', async () => {
    const admin = await createUser(db, 'sync-refund-admin@example.test', true);
    // One day: rental 12000 and service fee 600, so the rental and one KLIA leg pass rental + service fee.
    const trip = kliaThenAddress(at(32));
    const q = await quoteTrip(kliaCar, at(32), at(33), trip);
    const r = await book(kliaCar, at(32), at(33), trip, q.total_sen, { email: 'sync-refund@example.test' });
    const bill = `bill_${r.booking_id}`;
    await db.query("insert into payments (booking_id, provider, checkout_session_id, amount_sen, status) values ($1, 'billplz', $2, $3, 'open')", [r.booking_id, bill, q.total_sen]);
    expect((await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [r.booking_id, bill, bill, q.total_sen])).r).toBe('paid');

    const refund = async (purpose: string, amount: number, key: string) => {
      const id = (
        await one<{ r: { refund_id: string } }>('select public.request_booking_refund($1,$2,$3,$4,$5,$6) as r', [r.booking_id, purpose, amount, 'Cancelled', key, admin])
      ).r.refund_id;
      await db.query('select public.complete_manual_refund($1, $2, $3)', [id, `TRX-${key}`, admin]);
    };
    const status = () => one('select payment_status, refunded_sen from bookings where id = $1', [r.booking_id]);

    expect(q.rental_total_sen + q.pickup_fee_sen).toBeGreaterThan(q.rental_total_sen + q.service_fee_sen);
    await refund('rental', q.rental_total_sen + q.pickup_fee_sen, `sync-rental-${r.booking_id}`);
    expect(await status()).toEqual({ payment_status: 'partially_refunded', refunded_sen: q.rental_total_sen + q.pickup_fee_sen });

    await refund('rental', q.return_fee_sen, `sync-return-${r.booking_id}`);
    expect((await status()).payment_status).toBe('partially_refunded');

    await refund('service_fee', q.service_fee_sen, `sync-fee-${r.booking_id}`);
    expect(await status()).toEqual({
      payment_status: 'refunded',
      refunded_sen: q.rental_total_sen + q.pickup_fee_sen + q.return_fee_sen + q.service_fee_sen,
    });
  });
});
