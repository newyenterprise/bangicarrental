import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let serena: string;
let unit: string;
let userA: string;
let hostA: string;
let listedCar: string;

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();

type Quote = {
  days: number;
  daily_rate_sen: number;
  rental_total_sen: number;
  deposit_sen: number;
  total_sen: number;
  prep_buffer_minutes: number;
  vehicle_id: string;
  host_id: string;
};
type HoldResult = { booking_id: string; reference: string; quote: Quote };

async function hold(vehicle: string, start: string, end: string, email = 'aina@example.test', renter: string | null = null) {
  const { rows } = await db.query<{ r: HoldResult }>(
    'select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r',
    [vehicle, start, end, 'Aina Test', email, '0123456789', 'ms', renter],
  );
  return rows[0].r;
}
// The arguments a verified payment passes to record_payment_success.
const paidArgs = (h: HoldResult, session = `cs_${h.reference}`) => [
  h.booking_id, session, `pi_${session}`, h.quote.total_sen, null, null, false,
];
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
// A verified payment of the booking's total, as the webhook records it.
async function payTotal(bookingId: string, session: string) {
  const { total_sen } = await one<{ total_sen: number }>('select total_sen from bookings where id = $1', [bookingId]);
  return (
    await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [bookingId, session, 'pi_' + session, total_sen])
  ).r;
}
// Makes a hold look like a booking made before fees: the renter pays the
// rental alone online and the deposit is taken in person.
const bookedBeforeFees = (bookingId: string) =>
  db.query(
    'update bookings set total_sen = rental_total_sen, deposit_online = false, service_fee_sen = 0, service_fee_pct = 0 where id = $1',
    [bookingId],
  );

beforeAll(async () => {
  db = await createTestDb();
  serena = (await one<{ id: string }>("select id from vehicle_models where slug='nissan-serena'")).id;
  unit = (await one<{ id: string }>('select id from vehicles where model_id=$1', [serena])).id;
  // A community host with one listed car; community bookings are open unless a test closes them.
  userA = await createUser(db, 'host-a@example.test');
  hostA = await createHost(db, userA);
  listedCar = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'A-LISTED', 'REG A-LISTED', 'listed', 20000, 30000) returning id`,
      [serena, hostA],
    )
  ).id;
  await db.query('update app_settings set community_bookings_enabled = true');
});

describe('catalogue and pricing', () => {
  it('seeds Serena as bookable and the others as unit-less previews', async () => {
    // Only the business's own cars: the test host's car is not seed data.
    const { rows } = await db.query<{ slug: string; status: string; units: number }>(
      `select m.slug, m.status,
              (select count(*)::int from vehicles v join hosts h on h.id = v.host_id where v.model_id = m.id and h.is_business) as units
       from vehicle_models m order by sort_order`,
    );
    expect(rows).toEqual([
      { slug: 'nissan-serena', status: 'bookable', units: 1 },
      { slug: 'toyota-vellfire', status: 'preview', units: 0 },
      { slug: 'toyota-alphard', status: 'preview', units: 0 },
    ]);
  });

  it('rounds a partial 24-hour period up to the next day', async () => {
    const q = async (s: string, e: string) =>
      (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [unit, s, e])).q;
    expect(await q(at(3, 10), at(5, 10))).toMatchObject({ days: 2, rental_total_sen: 70000 });
    expect(await q(at(3, 10), at(5, 11))).toMatchObject({ days: 3, rental_total_sen: 105000 });
  });

  it('refuses a car type with no cars', async () => {
    const shown = await one<{ n: number }>("select count(*)::int as n from public_vehicles where model_slug = 'toyota-vellfire'");
    expect(shown.n).toBe(0);
    const missing = '00000000-0000-4000-8000-000000000000';
    await expect(hold(missing, at(3), at(4))).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
    await expect(db.query('select public.quote_vehicle($1,$2,$3)', [missing, at(3), at(4)])).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
  });

  it('prices from the car, not the car type', async () => {
    await db.query('update vehicles set daily_rate_sen = 12000, deposit_sen = 20000 where id = $1', [listedCar]);
    const q = (await one<{ q: Quote }>('select public.quote_vehicle($1,$2,$3) as q', [listedCar, at(3), at(5)])).q;
    expect(q).toMatchObject({ days: 2, daily_rate_sen: 12000, rental_total_sen: 24000, deposit_sen: 20000, vehicle_id: listedCar, host_id: hostA });
  });

  it('keeps the car\'s own turnaround buffer on the quote and the hold', async () => {
    await db.query('update vehicles set prep_buffer_minutes = 300 where id = $1', [listedCar]);
    const h = await hold(listedCar, at(6), at(7), 'buffer@example.test');
    expect(h.quote.prep_buffer_minutes).toBe(300);
    // the car is busy until the return time plus its own 300 minutes
    const occ = await one<{ ok: boolean }>('select upper(period) = $2::timestamptz as ok from occupancy where booking_id = $1', [h.booking_id, at(7, 15)]);
    expect(occ.ok).toBe(true);
    await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    await db.query('update vehicles set prep_buffer_minutes = 120 where id = $1', [listedCar]);
  });

  it('keeps community cars closed until the setting is on, but not the business car', async () => {
    await db.query('update app_settings set community_bookings_enabled = false');
    try {
      await expect(hold(listedCar, at(3), at(4))).rejects.toThrow(/COMMUNITY_CLOSED/);
      const h = await hold(unit, at(3), at(4), 'closed@example.test');
      expect(h.booking_id).toBeTruthy();
      await db.query('select public.release_booking_hold($1)', [h.booking_id]);
    } finally {
      await db.query('update app_settings set community_bookings_enabled = true');
    }
  });

  it('refuses a host booking their own car', async () => {
    await expect(db.query('select public.quote_vehicle($1,$2,$3,$4)', [listedCar, at(3), at(4), userA])).rejects.toThrow(/OWN_VEHICLE/);
    await expect(hold(listedCar, at(3), at(4), 'own@example.test', userA)).rejects.toThrow(/OWN_VEHICLE/);
  });

  it('refuses dates that end after the road tax or insurance expires', async () => {
    await db.query("update vehicles set insurance_expiry = '2031-01-05' where id = $1", [listedCar]);
    await expect(hold(listedCar, at(4), at(6))).rejects.toThrow(/DOCS_EXPIRE/);
    const ok = await hold(listedCar, at(4), at(5), 'docs@example.test');
    expect(ok.booking_id).toBeTruthy();
    await db.query('select public.release_booking_hold($1)', [ok.booking_id]);
    await db.query("update vehicles set insurance_expiry = null, road_tax_expiry = '2031-01-05' where id = $1", [listedCar]);
    await expect(hold(listedCar, at(4), at(6))).rejects.toThrow(/DOCS_EXPIRE/);
    await db.query('update vehicles set road_tax_expiry = null where id = $1', [listedCar]);
  });

  it('refuses a draft, paused or suspended car, a suspended host, a hidden car type and a car with no price', async () => {
    for (const s of ['draft', 'pending_review', 'paused', 'rejected', 'suspended']) {
      await db.query('update vehicles set listing_status = $2 where id = $1', [listedCar, s]);
      await expect(hold(listedCar, at(8), at(9))).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
    }
    await db.query("update vehicles set listing_status = 'listed' where id = $1", [listedCar]);
    await db.query("update hosts set status = 'suspended' where id = $1", [hostA]);
    await expect(hold(listedCar, at(8), at(9))).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
    await db.query("update hosts set status = 'approved' where id = $1", [hostA]);
    await db.query("update vehicle_models set status = 'hidden' where id = $1", [serena]);
    await expect(hold(listedCar, at(8), at(9))).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
    await db.query("update vehicle_models set status = 'bookable' where id = $1", [serena]);
    await db.query('update vehicles set daily_rate_sen = 0 where id = $1', [listedCar]);
    await expect(hold(listedCar, at(8), at(9))).rejects.toThrow(/VEHICLE_NOT_BOOKABLE/);
    await db.query('update vehicles set daily_rate_sen = 20000 where id = $1', [listedCar]);
    const h = await hold(listedCar, at(8), at(9), 'back@example.test');
    expect(h.booking_id).toBeTruthy();
    await db.query('select public.release_booking_hold($1)', [h.booking_id]);
  });

  it('enforces the lead time and a sane period', async () => {
    const soon = new Date(Date.now() + 3600_000).toISOString();
    const later = new Date(Date.now() + 90000_000).toISOString();
    await expect(hold(unit, soon, later)).rejects.toThrow(/LEAD_TIME/);
    await expect(hold(unit, at(5), at(4))).rejects.toThrow(/INVALID_PERIOD/);
    const { max_rental_days: max } = await one<{ max_rental_days: number }>('select max_rental_days from app_settings');
    await expect(hold(unit, at(1), at(1 + max + 1))).rejects.toThrow(/TOO_LONG/);
  });

  it('reports availability for one car', async () => {
    const free = (id: string, s: string, e: string) =>
      one<{ r: boolean }>('select public.vehicle_is_available($1,$2,$3) as r', [id, s, e]).then((x) => x.r);
    expect(await free(unit, at(300), at(301))).toBe(true);
    await db.query("update vehicles set listing_status = 'paused' where id = $1", [listedCar]);
    expect(await free(listedCar, at(300), at(301))).toBe(false);
    await db.query("update vehicles set listing_status = 'listed' where id = $1", [listedCar]);
    expect(await free(listedCar, at(300), at(301))).toBe(true);
  });
});

describe('per-model functions', () => {
  it('are gone: the site books a specific car', async () => {
    const left = await db.query(
      "select proname from pg_proc where pronamespace = 'public'::regnamespace and proname in ('quote_rental', 'model_is_available', 'create_booking_hold')",
    );
    expect(left.rows).toEqual([]);
  });
});

describe('occupancy', () => {
  it('lets only one customer hold the last unit, and rejects an overlapping admin block', async () => {
    const first = await hold(unit, at(10), at(12), 'a@example.test');
    expect(first.reference).toMatch(/^BCR-[A-Z2-9]{6}$/);
    await expect(hold(unit, at(11), at(13), 'b@example.test')).rejects.toThrow(/UNAVAILABLE/);
    await expect(
      db.query(
        `insert into occupancy (vehicle_id, period, kind, reason) values ($1, tstzrange($2,$3,'[)'), 'block', 'maintenance')`,
        [unit, at(11), at(11, 15)],
      ),
    ).rejects.toThrow(/occupancy_no_overlap/);
  });

  it('applies the turnaround buffer with half-open periods', async () => {
    // Serena buffer is 120 minutes; the first hold ends on the 12th at 10:00.
    await expect(hold(unit, at(12, 11), at(13, 11), 'c@example.test')).rejects.toThrow(/UNAVAILABLE/);
    const ok = await hold(unit, at(12, 12), at(13, 12), 'c@example.test');
    expect(ok.booking_id).toBeTruthy();
    // a block may start exactly when the buffered period ends
    await db.query(
      `insert into occupancy (vehicle_id, period, kind, reason) values ($1, tstzrange($2,$3,'[)'), 'block', 'personal')`,
      [unit, at(13, 14), at(14, 14)],
    );
  });

  it('releases an abandoned checkout so the dates can be booked again', async () => {
    const abandoned = await hold(unit, at(20), at(21), 'd@example.test');
    await expect(hold(unit, at(20), at(21), 'e@example.test')).rejects.toThrow(/UNAVAILABLE/);
    expect((await one<{ r: boolean }>('select public.release_booking_hold($1) as r', [abandoned.booking_id])).r).toBe(true);
    expect((await one<{ status: string }>('select status from bookings where id=$1', [abandoned.booking_id])).status).toBe('expired');
    const next = await hold(unit, at(20), at(21), 'e@example.test');
    expect(next.booking_id).toBeTruthy();
    // releasing twice is a no-op
    expect((await one<{ r: boolean }>('select public.release_booking_hold($1) as r', [abandoned.booking_id])).r).toBe(false);
  });

  it('limits unpaid holds per email', async () => {
    await hold(unit, at(40), at(41), 'spam@example.test');
    await hold(unit, at(42), at(43), 'spam@example.test');
    await expect(hold(unit, at(44), at(45), 'spam@example.test')).rejects.toThrow(/TOO_MANY_HOLDS/);
  });
});

describe('payments', () => {
  it('confirms once; duplicate events create one paid booking and one confirmation email', async () => {
    const b = await hold(unit, at(50), at(52), 'pay@example.test');
    expect(await payTotal(b.booking_id, 'cs_1')).toBe('paid');
    expect(await payTotal(b.booking_id, 'cs_1')).toBe('already_paid');
    expect(await payTotal(b.booking_id, 'cs_1')).toBe('already_paid');
    const row = await one<{ status: string; payment_status: string }>('select status, payment_status from bookings where id=$1', [b.booking_id]);
    expect(row).toEqual({ status: 'confirmed', payment_status: 'paid' });
    const counts = await one<{ emails: number; payments: number; drivers: number; kind: string }>(
      `select (select count(*)::int from email_outbox where booking_id=$1 and template='payment_confirmed') as emails,
              (select count(*)::int from payments where booking_id=$1) as payments,
              (select count(*)::int from drivers where booking_id=$1) as drivers,
              (select kind from occupancy where booking_id=$1) as kind`,
      [b.booking_id],
    );
    expect(counts).toEqual({ emails: 1, payments: 1, drivers: 1, kind: 'booking' });
    // a paid booking can no longer be released as an abandoned hold
    expect((await one<{ r: boolean }>('select public.release_booking_hold($1) as r', [b.booking_id])).r).toBe(false);
  });

  it('still confirms a payment that arrives after the car was paused, and alerts the admin', async () => {
    const h = await hold(listedCar, at(12), at(13), 'paused@example.test');
    await db.query("update vehicles set listing_status = 'paused' where id = $1", [listedCar]);
    const r = await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4,$5,$6,$7) as r', paidArgs(h));
    expect(r.r).toBe('paid');
    await db.query("update vehicles set listing_status = 'listed' where id = $1", [listedCar]);
    const mail = await db.query("select template from email_outbox where booking_id = $1 and template = 'admin_booking_on_unlisted_car'", [h.booking_id]);
    expect(mail.rows).toHaveLength(1);
    // a replayed payment queues nothing more
    await db.query('select public.record_payment_success($1,$2,$3,$4,$5,$6,$7)', paidArgs(h));
    const again = await db.query("select 1 from email_outbox where booking_id = $1 and template = 'admin_booking_on_unlisted_car'", [h.booking_id]);
    expect(again.rows).toHaveLength(1);
  });

  it('tells the host about a paid booking in their language, and tells the admin nothing extra for a listed car', async () => {
    await db.query("update profiles set locale = 'en' where id = $1", [userA]);
    const h = await hold(listedCar, at(14), at(15), 'hostmail@example.test');
    expect(await one('select host_id from bookings where id = $1', [h.booking_id])).toEqual({ host_id: hostA });
    await db.query('select public.record_payment_success($1,$2,$3,$4,$5,$6,$7)', paidArgs(h));
    const mail = await db.query<{ template: string; to_email: string; locale: string }>(
      "select template, to_email, locale from email_outbox where booking_id = $1 and template in ('host_booking_paid', 'admin_booking_on_unlisted_car')",
      [h.booking_id],
    );
    expect(mail.rows).toEqual([{ template: 'host_booking_paid', to_email: 'host', locale: 'en' }]);
    await db.query("update profiles set locale = 'ms' where id = $1", [userA]);
  });

  it('re-secures the car for a late payment when it is still free', async () => {
    const b = await hold(unit, at(60), at(61), 'late1@example.test');
    await db.query('select public.release_booking_hold($1)', [b.booking_id]);
    expect(await payTotal(b.booking_id, 'cs_late1')).toBe('paid');
  });

  it('never double-books: a late payment for a taken unit is flagged for refund', async () => {
    const b = await hold(unit, at(70), at(71), 'late2@example.test');
    await db.query('select public.release_booking_hold($1)', [b.booking_id]);
    const winner = await hold(unit, at(70), at(71), 'winner@example.test');
    expect(await payTotal(winner.booking_id, 'cs_winner')).toBe('paid');
    expect(await payTotal(b.booking_id, 'cs_late2')).toBe('needs_attention');
    expect(await payTotal(b.booking_id, 'cs_late2')).toBe('needs_attention');
    const row = await one<{ status: string; payment_status: string; attention_reason: string }>(
      'select status, payment_status, attention_reason from bookings where id=$1',
      [b.booking_id],
    );
    expect(row).toEqual({ status: 'expired', payment_status: 'needs_attention', attention_reason: 'late_payment_unit_taken' });
    const alerts = await one<{ n: number }>(
      "select count(*)::int as n from email_outbox where booking_id=$1 and template='admin_payment_attention'",
      [b.booking_id],
    );
    expect(alerts.n).toBe(1);
    const occ = await one<{ n: number }>('select count(*)::int as n from occupancy where booking_id=$1', [b.booking_id]);
    expect(occ.n).toBe(0);
  });

  it('refunds: idempotent per key and never more than was paid', async () => {
    const b = await hold(unit, at(80), at(82), 'refund@example.test');
    await bookedBeforeFees(b.booking_id);
    await payTotal(b.booking_id, 'cs_refund');
    const req = async (amount: number, key: string) =>
      (await one<{ r: { refund_id: string; duplicate: boolean } }>(
        'select public.request_refund($1,$2,$3,$4,null) as r',
        [b.booking_id, amount, 'Customer cancelled', key],
      )).r;
    const first = await req(30000, 'key-1');
    const again = await req(30000, 'key-1');
    expect(again).toMatchObject({ refund_id: first.refund_id, duplicate: true });
    await expect(req(50000, 'key-2')).rejects.toThrow(/EXCEEDS_PAID/);
    await db.query("update refunds set status='succeeded' where id=$1", [first.refund_id]);
    await db.query('select public.sync_refund_totals($1)', [b.booking_id]);
    expect(await one('select payment_status, refunded_sen from bookings where id=$1', [b.booking_id])).toEqual({
      payment_status: 'partially_refunded',
      refunded_sen: 30000,
    });
  });

  it('keeps the security deposit ledger separate from rental revenue', async () => {
    const b = await hold(unit, at(90), at(91), 'deposit@example.test');
    await bookedBeforeFees(b.booking_id);
    await payTotal(b.booking_id, 'cs_deposit');
    const dep = async (kind: string, amount: number, key: string, reason: string | null = null) =>
      (await one<{ r: string }>(
        'select public.record_deposit_transaction($1,$2,$3,$4,$5,$6,null) as r',
        [b.booking_id, kind, amount, 'cash', reason, key],
      )).r;
    expect(await dep('collected', 50000, 'd1')).toBe('recorded');
    expect(await dep('collected', 50000, 'd1')).toBe('duplicate');
    await expect(dep('deduction', 5000, 'd2')).rejects.toThrow(/REASON_REQUIRED/);
    expect(await dep('deduction', 5000, 'd2', 'Fuel short by one bar')).toBe('recorded');
    await expect(dep('returned', 50000, 'd3')).rejects.toThrow(/EXCEEDS_COLLECTED/);
    expect(await dep('returned', 45000, 'd3')).toBe('recorded');
    const row = await one<{ deposit_status: string; payment_status: string; rental_total_sen: number }>(
      'select deposit_status, payment_status, rental_total_sen from bookings where id=$1',
      [b.booking_id],
    );
    expect(row).toEqual({ deposit_status: 'settled', payment_status: 'paid', rental_total_sen: 35000 });
    const revenue = await one<{ n: number }>(
      "select coalesce(sum(amount_sen),0)::int as n from payments where booking_id=$1 and status='succeeded'",
      [b.booking_id],
    );
    expect(revenue.n).toBe(35000);
  });
});

describe('admin booking changes', () => {
  it('rejects a move onto occupied dates and applies a free one', async () => {
    const a = await hold(unit, at(100), at(101), 'move-a@example.test');
    const b = await hold(unit, at(103), at(104), 'move-b@example.test');
    await payTotal(a.booking_id, 'cs_ma');
    await payTotal(b.booking_id, 'cs_mb');
    await expect(
      db.query('select public.move_booking($1,$2,$3,$4,null)', [a.booking_id, unit, at(103, 12), at(104, 12)]),
    ).rejects.toThrow(/UNAVAILABLE/);
    await db.query('select public.move_booking($1,$2,$3,$4,null)', [a.booking_id, unit, at(106), at(108)]);
    expect(await one('select days, details_version from bookings where id=$1', [a.booking_id])).toEqual({ days: 2, details_version: 2 });
    expect((await one<{ r: boolean }>("select public.cancel_booking($1,'test',null) as r", [b.booking_id])).r).toBe(true);
    expect((await one<{ n: number }>('select count(*)::int as n from occupancy where booking_id=$1', [b.booking_id])).n).toBe(0);
  });

  it('no longer offers bookings added by hand', async () => {
    const { rows } = await db.query("select 1 from pg_proc where proname = 'create_manual_booking'");
    expect(rows).toHaveLength(0);
  });
});

describe('row level security', () => {
  let renterA: string;
  let renterB: string;
  let admin: string;
  let bookingA: string;
  let bookingB: string;

  beforeAll(async () => {
    renterA = await createUser(db, 'renter-a@example.test');
    renterB = await createUser(db, 'renter-b@example.test');
    admin = await createUser(db, 'owner@example.test', true);
    // The renter is on the booking before it is paid, so the driver is created for their account.
    bookingA = (await hold(unit, at(120), at(121), 'renter-a@example.test', renterA)).booking_id;
    bookingB = (await hold(unit, at(123), at(124), 'renter-b@example.test', renterB)).booking_id;
    for (const [id, session] of [[bookingA, 'cs_ra'], [bookingB, 'cs_rb']]) {
      await payTotal(id, session);
    }
    const template = (await one<{ id: string }>("select id from agreement_templates where locale='ms'")).id;
    for (const id of [bookingA, bookingB]) {
      const driver = (await one<{ driver_id: string }>('select driver_id from booking_drivers where booking_id=$1', [id])).driver_id;
      await db.query(
        `insert into documents (driver_id, kind, storage_path, mime_type, size_bytes) values ($1,'licence',$2,'image/jpeg',1000)`,
        [driver, `${id}/licence.jpg`],
      );
      await db.query(
        `insert into agreements (booking_id, version, template_id, locale, title, rendered_body, details_hash, status) values ($1,1,$2,'ms','t','b','h','signed')`,
        [id, template],
      );
    }
  });

  const count = async (table: string) => (await one<{ n: number }>(`select count(*)::int as n from ${table}`)).n;

  it('shows a renter only their own booking, drivers, documents, agreement and payments', async () => {
    await asUser(db, renterA, async () => {
      const { rows } = await db.query<{ id: string }>('select id from bookings');
      expect(rows.map((r) => r.id)).toEqual([bookingA]);
      for (const table of ['booking_drivers', 'agreements', 'payments']) {
        expect(await count(table)).toBe(1);
        expect((await one<{ booking_id: string }>(`select booking_id from ${table}`)).booking_id).toBe(bookingA);
      }
      // drivers and documents belong to the account, not to a booking
      expect(await count('drivers')).toBe(1);
      expect((await one<{ owner_id: string }>('select owner_id from drivers')).owner_id).toBe(renterA);
      expect(await count('documents')).toBe(1);
      expect((await one<{ storage_path: string }>('select storage_path from documents')).storage_path).toBe(`${bookingA}/licence.jpg`);
      expect((await db.query('select 1 from documents where storage_path=$1', [`${bookingB}/licence.jpg`])).rows).toHaveLength(0);
      expect((await db.query('select 1 from agreements where booking_id=$1', [bookingB])).rows).toHaveLength(0);
    });
  });

  it('hides private tables from renters and everything but the catalogue from visitors', async () => {
    await asUser(db, renterA, async () => {
      for (const table of ['vehicles', 'occupancy', 'app_settings', 'audit_log', 'email_outbox', 'agreement_templates']) {
        expect(await count(table)).toBe(0);
      }
      expect(await count('profiles')).toBe(1);
    });
    await asUser(db, null, async () => {
      expect(await count('vehicle_models')).toBe(3);
      await expect(db.query('select 1 from bookings')).rejects.toThrow(/permission denied/);
      await expect(db.query('select 1 from vehicles')).rejects.toThrow(/permission denied/);
    });
    await db.query("update vehicle_models set status='hidden' where slug='toyota-alphard'");
    await asUser(db, null, async () => expect(await count('vehicle_models')).toBe(2));
    await db.query("update vehicle_models set status='preview' where slug='toyota-alphard'");
  });

  it('blocks renters from writing roles, prices, payment state, decisions and from calling server functions', async () => {
    await asUser(db, renterA, async () => {
      const denied = [
        `update profiles set role='admin'`,
        `update bookings set payment_status='paid', rental_total_sen=1`,
        `update vehicle_models set daily_rate_sen=1`,
        `update drivers set status='approved'`,
        `insert into verification_decisions (driver_id, decision) select id, 'approved' from drivers`,
        `delete from documents`,
        `insert into occupancy (vehicle_id, period, kind) select vehicle_id, tstzrange(now(), now() + interval '1 day', '[)'), 'block' from bookings`,
      ];
      for (const sql of denied) await expect(db.query(sql), sql).rejects.toThrow(/permission denied/);
      await expect(db.query('select public.record_payment_success($1,$2,$3,$4)', [bookingA, 'x', 'y', 1])).rejects.toThrow(/permission denied/);
      await expect(
        db.query('select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8)', [unit, at(200), at(201), 'x', 'x@example.test', '1', 'ms', null]),
      ).rejects.toThrow(/permission denied/);
      await expect(db.query('select public.quote_vehicle($1,$2,$3)', [unit, at(200), at(201)])).rejects.toThrow(/permission denied/);
      await expect(db.query('select public.vehicle_is_available($1,$2,$3)', [unit, at(200), at(201)])).rejects.toThrow(/permission denied/);
      await expect(db.query('select public.request_refund($1,$2,$3,$4,null)', [bookingA, 100, 'x', 'k'])).rejects.toThrow(/permission denied/);
    });
    expect((await one<{ role: string }>('select role from profiles where id=$1', [renterA])).role).toBe('renter');
  });

  it('lets an admin read across renters', async () => {
    await asUser(db, admin, async () => {
      expect(await count('bookings')).toBeGreaterThan(2);
      expect(await count('vehicles')).toBe(2);
      expect(await count('agreement_templates')).toBe(8);
    });
  });
});
