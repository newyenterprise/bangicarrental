import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let serena: string;
let serenaUnit: string;
let businessHost: string;
let userA: string;
let userB: string;
let admin: string;
let hostA: string;
let hostB: string;
let hostSuspended: string;
let listedCar: string;
let draftCar: string;
let suspendedHostCar: string;
let pendingBooking: string;
let confirmedBooking: string;
let otherBooking: string;

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

async function addCar(hostId: string, status: string, label: string) {
  const row = await one<{ id: string }>(
    `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen, area, address, postcode)
     values ($1, $2, $3, $4, $5, 20000, 30000, 'Bandar Baru Bangi', '1 Jalan Rahsia', '43650') returning id`,
    [serena, hostId, label, `REG ${label}`, status],
  );
  return row.id;
}

async function addBooking(vehicleId: string, reference: string, status: string, start: string, end: string) {
  const row = await one<{ id: string }>(
    `insert into bookings (reference, customer_name, customer_email, customer_phone, model_id, vehicle_id,
       starts_at, ends_at, status, days, daily_rate_sen, rental_total_sen, deposit_sen)
     values ($1, 'Aina Test', 'aina@example.test', '0123456789', $2, $3, $4, $5, $6, 1, 20000, 20000, 30000) returning id`,
    [reference, serena, vehicleId, start, end, status],
  );
  return row.id;
}

beforeAll(async () => {
  db = await createTestDb();
  serena = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  serenaUnit = (await one<{ id: string }>('select id from vehicles where model_id = $1', [serena])).id;
  businessHost = (await one<{ id: string }>('select id from hosts where is_business')).id;
  userA = await createUser(db, 'listing-a@example.test');
  userB = await createUser(db, 'listing-b@example.test');
  const userS = await createUser(db, 'listing-s@example.test');
  admin = await createUser(db, 'listing-admin@example.test', true);
  hostA = await createHost(db, userA);
  hostB = await createHost(db, userB);
  hostSuspended = await createHost(db, userS, 'suspended');
  listedCar = await addCar(hostA, 'listed', 'A-LISTED');
  draftCar = await addCar(hostB, 'draft', 'B-DRAFT');
  suspendedHostCar = await addCar(hostSuspended, 'listed', 'S-LISTED');
  // The host is filled in from the vehicle by the trigger.
  pendingBooking = await addBooking(listedCar, 'BCR-LIST01', 'pending_payment', at(3), at(4));
  confirmedBooking = await addBooking(listedCar, 'BCR-LIST02', 'confirmed', at(10), at(11));
  otherBooking = await addBooking(serenaUnit, 'BCR-LIST03', 'confirmed', at(3), at(4));
});

describe('listings', () => {
  it('moves the Serena unit to the business host with the model price and listed status', async () => {
    const v = await one(
      'select h.is_business, v.daily_rate_sen, v.deposit_sen, v.prep_buffer_minutes, v.listing_status, v.area from vehicles v join hosts h on h.id = v.host_id where v.id = $1',
      [serenaUnit],
    );
    expect(v).toEqual({ is_business: true, daily_rate_sen: 35000, deposit_sen: 50000, prep_buffer_minutes: 120, listing_status: 'listed', area: 'Bangi' });
  });

  it('starts every price limit open and gives a new car no description or address', async () => {
    const m = await one('select min_daily_rate_sen, max_daily_rate_sen, max_deposit_sen from vehicle_models where id = $1', [serena]);
    expect(m).toEqual({ min_daily_rate_sen: null, max_daily_rate_sen: null, max_deposit_sen: null });
    const v = await one('select description_ms, description_en, address, postcode, pickup_instructions_ms, pickup_instructions_en, review_note from vehicles where id = $1', [draftCar]);
    expect(v).toEqual({ description_ms: '', description_en: '', address: '1 Jalan Rahsia', postcode: '43650', pickup_instructions_ms: '', pickup_instructions_en: '', review_note: null });
    const fresh = await one<{ listing_status: string; daily_rate_sen: number; prep_buffer_minutes: number }>(
      `insert into vehicles (model_id, host_id) values ($1, $2) returning listing_status, daily_rate_sen, prep_buffer_minutes`,
      [serena, hostA],
    );
    expect(fresh).toEqual({ listing_status: 'draft', daily_rate_sen: 0, prep_buffer_minutes: 120 });
    await db.query("delete from vehicles where label = '' and host_id = $1 and listing_status = 'draft'", [hostA]);
  });

  it('refuses an unknown listing status, a buffer above two days and a vehicle with no host', async () => {
    await expect(db.query("insert into vehicles (model_id, host_id, listing_status) values ($1, $2, 'live')", [serena, hostA])).rejects.toThrow();
    await expect(db.query('insert into vehicles (model_id, host_id, prep_buffer_minutes) values ($1, $2, 2881)', [serena, hostA])).rejects.toThrow();
    await expect(db.query('insert into vehicles (model_id, host_id, prep_buffer_minutes) values ($1, $2, -1)', [serena, hostA])).rejects.toThrow();
    await expect(db.query('insert into vehicles (model_id) values ($1)', [serena])).rejects.toThrow();
  });

  it('shows visitors only listed cars of approved hosts, without registration or address', async () => {
    const r = await asUser(db, null, () => db.query('select * from public_vehicles'));
    expect(r.rows.map((x) => (x as { id: string }).id).sort()).toEqual([listedCar, serenaUnit].sort());
    expect(Object.keys(r.rows[0] as object).sort()).toEqual(
      [
        'id', 'model_id', 'model_name', 'model_slug', 'seats', 'transmission', 'model_year', 'colour', 'description_ms',
        'description_en', 'area', 'daily_rate_sen', 'deposit_sen', 'host_first_name', 'cover_photo_path', 'sort_order', 'is_community',
        'klia_enabled', 'klia_fee_sen', 'delivery_enabled', 'delivery_base_fee_sen', 'delivery_per_km_sen', 'delivery_max_km',
      ].sort(),
    );
    expect(Object.keys(r.rows[0] as object)).not.toEqual(expect.arrayContaining(['registration_no', 'address', 'postcode', 'host_id', 'home_lat', 'home_lng']));
    await expect(asUser(db, null, () => db.query('select 1 from vehicles'))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, null, () => db.query('select 1 from hosts'))).rejects.toThrow(/permission denied/);
  });

  it('marks a car as community unless the business owns it', async () => {
    const r = await asUser(db, null, () => db.query('select id, is_community from public_vehicles order by is_community'));
    expect(r.rows).toEqual([
      { id: serenaUnit, is_community: false },
      { id: listedCar, is_community: true },
    ]);
  });

  it('shows a community host\'s first name, the business\'s whole name and the first photo as the cover, and hides cars of hidden models', async () => {
    await db.query("insert into vehicle_photos (vehicle_id, storage_path, sort_order) values ($1, 'a/second.jpg', 2), ($1, 'a/first.jpg', 1)", [listedCar]);
    const r = await asUser(db, null, () =>
      db.query('select id, host_first_name, cover_photo_path from public_vehicles order by host_first_name'),
    );
    expect(r.rows).toEqual([
      { id: serenaUnit, host_first_name: 'Bangi Car Rental', cover_photo_path: null },
      { id: listedCar, host_first_name: 'Test', cover_photo_path: 'a/first.jpg' },
    ]);
    await db.query("update vehicle_models set status = 'hidden' where id = $1", [serena]);
    const hidden = await asUser(db, null, () => db.query('select id from public_vehicles'));
    expect(hidden.rows).toEqual([]);
    await db.query("update vehicle_models set status = 'bookable' where id = $1", [serena]);
  });

  it('stops showing a car once it is paused, pending review, or its host is suspended', async () => {
    for (const status of ['paused', 'pending_review', 'rejected', 'suspended']) {
      await db.query('update vehicles set listing_status = $2 where id = $1', [listedCar, status]);
      const r = await asUser(db, null, () => db.query('select id from public_vehicles'));
      expect(r.rows.map((x) => (x as { id: string }).id)).toEqual([serenaUnit]);
    }
    await db.query("update vehicles set listing_status = 'listed' where id = $1", [listedCar]);
  });

  it('does not show a car that has no price', async () => {
    await db.query('update vehicles set daily_rate_sen = 0 where id = $1', [listedCar]);
    const r = await asUser(db, null, () => db.query('select id from public_vehicles'));
    expect(r.rows.map((x) => (x as { id: string }).id)).toEqual([serenaUnit]);
    await db.query('update vehicles set daily_rate_sen = 20000 where id = $1', [listedCar]);
  });

  it('lets a host read their own vehicles and nobody else\'s', async () => {
    const r = await asUser(db, userA, () => db.query('select id from vehicles'));
    expect(r.rows.map((x) => (x as { id: string }).id)).toEqual([listedCar]);
    const b = await asUser(db, userB, () => db.query('select id from vehicles'));
    expect(b.rows.map((x) => (x as { id: string }).id)).toEqual([draftCar]);
  });

  it('lets an admin read every vehicle and a signed-in non-host read none', async () => {
    const all = await asUser(db, admin, () => db.query('select id from vehicles'));
    expect(all.rows).toHaveLength(4);
    const stranger = await createUser(db, 'listing-stranger@example.test');
    const none = await asUser(db, stranger, () => db.query('select id from vehicles'));
    expect(none.rows).toEqual([]);
  });

  it('lets a suspended host still read their own vehicle', async () => {
    const userS = (await one<{ user_id: string }>('select user_id from hosts where id = $1', [hostSuspended])).user_id;
    const r = await asUser(db, userS, () => db.query('select id from vehicles'));
    expect(r.rows.map((x) => (x as { id: string }).id)).toEqual([suspendedHostCar]);
  });

  it('lets a host read the photos, occupancy and handovers of their own cars only', async () => {
    await db.query("insert into vehicle_photos (vehicle_id, storage_path) values ($1, 'b/photo.jpg')", [draftCar]);
    const photos = await asUser(db, userA, () => db.query('select storage_path from vehicle_photos order by storage_path'));
    expect(photos.rows).toEqual([{ storage_path: 'a/first.jpg' }, { storage_path: 'a/second.jpg' }]);

    await db.query("insert into occupancy (vehicle_id, period, kind, reason) values ($1, tstzrange($3, $4, '[)'), 'block', 'personal'), ($2, tstzrange($3, $4, '[)'), 'block', 'personal')", [listedCar, draftCar, at(20), at(21)]);
    const occ = await asUser(db, userA, () => db.query('select vehicle_id from occupancy'));
    expect(occ.rows).toEqual([{ vehicle_id: listedCar }]);

    const h1 = await one<{ id: string }>("insert into handovers (booking_id, kind) values ($1, 'pickup') returning id", [confirmedBooking]);
    const h2 = await one<{ id: string }>("insert into handovers (booking_id, kind) values ($1, 'pickup') returning id", [otherBooking]);
    await db.query("insert into handover_photos (handover_id, booking_id, storage_path) values ($1, $2, 'h/one.jpg'), ($3, $4, 'h/two.jpg')", [h1.id, confirmedBooking, h2.id, otherBooking]);
    const handovers = await asUser(db, userA, () => db.query('select id from handovers'));
    expect(handovers.rows).toEqual([{ id: h1.id }]);
    const handoverPhotos = await asUser(db, userA, () => db.query('select storage_path from handover_photos'));
    expect(handoverPhotos.rows).toEqual([{ storage_path: 'h/one.jpg' }]);
  });

  it('gives a host their bookings through host_bookings, with the phone only once confirmed', async () => {
    const r = await asUser(db, userA, () => db.query('select id, customer_phone from host_bookings order by status'));
    expect(r.rows).toEqual([
      { id: confirmedBooking, customer_phone: '0123456789' },
      { id: pendingBooking, customer_phone: null },
    ]);
    const direct = await asUser(db, userA, () => db.query('select id from bookings'));
    expect(direct.rows).toHaveLength(0);
    // The renter's email and identity are not part of the host view.
    const cols = await asUser(db, userA, () => db.query('select * from host_bookings limit 1'));
    expect(Object.keys(cols.rows[0] as object).sort()).toEqual(
      [
        'id', 'reference', 'vehicle_id', 'starts_at', 'ends_at', 'status', 'payment_status', 'rental_status', 'days',
        'rental_total_sen', 'deposit_sen', 'customer_name', 'customer_phone', 'ready_for_pickup', 'handover_refused_at',
        'handover_refused_note', 'commission_sen', 'host_earnings_sen', 'approval_status', 'host_respond_by', 'pay_by',
        'pickup_place', 'return_place', 'pickup_address', 'return_address', 'pickup_distance_m', 'return_distance_m',
        'pickup_fee_sen', 'return_fee_sen', 'flight_number', 'flight_arrives_at', 'return_flight_number',
      ].sort(),
    );
  });

  it('shows host_bookings to approved hosts only: not to visitors, other hosts, suspended hosts or plain users', async () => {
    await expect(asUser(db, null, () => db.query('select 1 from host_bookings'))).rejects.toThrow(/permission denied/);
    const b = await asUser(db, userB, () => db.query('select id from host_bookings'));
    expect(b.rows).toEqual([]);
    const userS = (await one<{ user_id: string }>('select user_id from hosts where id = $1', [hostSuspended])).user_id;
    const s = await asUser(db, userS, () => db.query('select id from host_bookings'));
    expect(s.rows).toEqual([]);
    const stranger = await createUser(db, 'listing-stranger2@example.test');
    const none = await asUser(db, stranger, () => db.query('select id from host_bookings'));
    expect(none.rows).toEqual([]);
  });

  it('gives a hold on a business car to the business host', async () => {
    const { rows } = await db.query<{ r: { booking_id: string } }>(
      'select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r',
      [serenaUnit, at(15), at(16), 'Aina Test', 'hold@example.test', '0123456789', 'ms', null],
    );
    const b = await one<{ host_id: string }>('select host_id from bookings where id = $1', [rows[0].r.booking_id]);
    expect(b.host_id).toBe(businessHost);
  });

  it('fills the booking host from the vehicle, and refuses a booking for an unknown vehicle', async () => {
    const b = await one<{ host_id: string }>('select host_id from bookings where id = $1', [pendingBooking]);
    expect(b.host_id).toBe(hostA);
    await expect(
      db.query(
        `insert into bookings (reference, customer_name, customer_email, customer_phone, model_id, vehicle_id, starts_at, ends_at, days, daily_rate_sen, rental_total_sen, deposit_sen)
         values ('BCR-NOVEH1', 'X', 'x@example.test', '1', $1, gen_random_uuid(), $2, $3, 1, 0, 0, 0)`,
        [serena, at(25), at(26)],
      ),
    ).rejects.toThrow();
  });

  it('gives no write access on the new tables or views to the API roles', async () => {
    await expect(asUser(db, userA, () => db.query("insert into vehicle_photos (vehicle_id, storage_path) values ($1, 'x.jpg')", [listedCar]))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, userA, () => db.query("update vehicles set listing_status = 'listed' where id = $1", [listedCar]))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, null, () => db.query('select 1 from vehicle_photos'))).rejects.toThrow(/permission denied/);
  });

  it('moves the booking to the new car\'s host when an admin moves it to another host\'s car', async () => {
    const id = await addBooking(listedCar, 'BCR-MOVE01', 'confirmed', at(30), at(31));
    expect((await one<{ host_id: string }>('select host_id from bookings where id = $1', [id])).host_id).toBe(hostA);
    await db.query('select public.move_booking($1, $2, $3, $4, $5)', [id, draftCar, at(30), at(31), admin]);
    expect((await one<{ host_id: string }>('select host_id from bookings where id = $1', [id])).host_id).toBe(hostB);
    const fromA = await asUser(db, userA, () => db.query('select id from host_bookings where id = $1', [id]));
    expect(fromA.rows).toEqual([]);
    const fromB = await asUser(db, userB, () => db.query('select id, customer_phone from host_bookings where id = $1', [id]));
    expect(fromB.rows).toEqual([{ id, customer_phone: '0123456789' }]);
    // Handover access follows the same host column.
    const h = await one<{ id: string }>("insert into handovers (booking_id, kind) values ($1, 'pickup') returning id", [id]);
    const handoversA = await asUser(db, userA, () => db.query('select id from handovers where id = $1', [h.id]));
    expect(handoversA.rows).toEqual([]);
    const handoversB = await asUser(db, userB, () => db.query('select id from handovers where id = $1', [h.id]));
    expect(handoversB.rows).toEqual([{ id: h.id }]);
  });

  it('blocks a moved booking\'s car for the car\'s own preparation time, not its type\'s', async () => {
    await db.query('update vehicles set prep_buffer_minutes = 45 where id = $1', [listedCar]);
    const id = await addBooking(listedCar, 'BCR-MOVE02', 'confirmed', at(40), at(41));
    await db.query('select public.move_booking($1, $2, $3, $4, $5)', [id, listedCar, at(42), at(43), admin]);
    const period = await one<{ lower: Date; upper: Date }>('select lower(period) as lower, upper(period) as upper from occupancy where booking_id = $1', [id]);
    expect(period.lower.toISOString()).toBe(at(42));
    // The car type (Serena) keeps its 120 minutes; the car's own 45 minutes apply.
    expect((await one<{ prep_buffer_minutes: number }>('select prep_buffer_minutes from vehicle_models where id = $1', [serena])).prep_buffer_minutes).toBe(120);
    expect(period.upper.toISOString()).toBe(new Date(new Date(at(43)).getTime() + 45 * 60_000).toISOString());
    await db.query('delete from bookings where id = $1', [id]);
    await db.query('update vehicles set prep_buffer_minutes = 120 where id = $1', [listedCar]);
  });

  it('deletes a car\'s photos with the car and links host documents to vehicles', async () => {
    const car = await addCar(hostA, 'draft', 'A-TEMP');
    await db.query("insert into vehicle_photos (vehicle_id, storage_path) values ($1, 'temp/p.jpg')", [car]);
    await db.query(
      "insert into host_documents (host_id, vehicle_id, kind, storage_path, mime_type, size_bytes) values ($1, $2, 'grant', 'temp/grant.pdf', 'application/pdf', 10)",
      [hostA, car],
    );
    await expect(
      db.query("insert into host_documents (host_id, vehicle_id, kind, storage_path, mime_type, size_bytes) values ($1, gen_random_uuid(), 'grant', 'temp/bad.pdf', 'application/pdf', 10)", [hostA]),
    ).rejects.toThrow();
    await db.query("delete from host_documents where storage_path = 'temp/grant.pdf'");
    await db.query('delete from vehicles where id = $1', [car]);
    expect((await one<{ n: number }>("select count(*)::int as n from vehicle_photos where storage_path = 'temp/p.jpg'")).n).toBe(0);
  });

  it('gives a hold on a specific car to the host of that car and to the renter who made it', async () => {
    const renter = await createUser(db, 'listing-renter@example.test');
    await db.query('update app_settings set community_bookings_enabled = true');
    const { rows } = await db.query<{ r: { booking_id: string; quote: { host_id: string; vehicle_id: string } } }>(
      'select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r',
      [listedCar, at(40), at(41), 'Aina Test', 'vehicle-hold@example.test', '0123456789', 'en', renter],
    );
    await db.query('update app_settings set community_bookings_enabled = false');
    const b = await one<{ host_id: string; renter_id: string; vehicle_id: string; model_id: string; daily_rate_sen: number; locale: string }>(
      'select host_id, renter_id, vehicle_id, model_id, daily_rate_sen, locale from bookings where id = $1',
      [rows[0].r.booking_id],
    );
    expect(b).toEqual({ host_id: hostA, renter_id: renter, vehicle_id: listedCar, model_id: serena, daily_rate_sen: 20000, locale: 'en' });
    expect(rows[0].r.quote).toMatchObject({ host_id: hostA, vehicle_id: listedCar });
    const seen = await asUser(db, userA, () => db.query('select id from host_bookings where id = $1', [rows[0].r.booking_id]));
    expect(seen.rows).toEqual([{ id: rows[0].r.booking_id }]);
  });

  it('lets a host read handovers and photos for their own cars only', async () => {
    const mine = await asUser(db, userA, () => db.query<{ booking_id: string }>('select booking_id from handovers'));
    expect(mine.rows.map((r) => r.booking_id)).toEqual([confirmedBooking]);
    // Host B has a handover of their own (the moved booking) but never sees host A's photos.
    const theirs = await asUser(db, userB, () => db.query<{ booking_id: string }>('select booking_id from handover_photos'));
    expect(theirs.rows.map((r) => r.booking_id)).not.toContain(confirmedBooking);
    const photos = await asUser(db, userA, () => db.query<{ booking_id: string }>('select booking_id from handover_photos'));
    expect(photos.rows.map((r) => r.booking_id)).toEqual([confirmedBooking]);
  });

  it('starts a handover unconfirmed with no problem, and a booking with no refusal', async () => {
    const id = await addBooking(listedCar, 'BCR-STEP01', 'confirmed', at(50), at(51));
    const h = await one("insert into handovers (booking_id, kind, mileage_km, fuel_eighths) values ($1, 'return', 100, 8) returning completed_at, problem, problem_note", [id]);
    expect(h).toEqual({ completed_at: null, problem: false, problem_note: '' });
    const b = await one('select handover_refused_at, handover_refused_note from bookings where id = $1', [id]);
    expect(b).toEqual({ handover_refused_at: null, handover_refused_note: null });
    await expect(asUser(db, userA, () => db.query("update handovers set completed_at = now() where booking_id = $1", [id]))).rejects.toThrow(/permission denied/);
  });

  it('tells the host when a booking is ready for pickup, and shows their refusal', async () => {
    const id = await addBooking(listedCar, 'BCR-STEP02', 'confirmed', at(60), at(61));
    const ready = async () =>
      (await asUser(db, userA, () => db.query<{ ready_for_pickup: boolean }>('select ready_for_pickup from host_bookings where id = $1', [id]))).rows[0]
        .ready_for_pickup;
    expect(await ready()).toBe(false);
    await db.query("update bookings set payment_status = 'paid' where id = $1", [id]);
    const renter = await createUser(db, 'listing-ready@example.test');
    const driver = (await one<{ id: string }>(
      "insert into drivers (owner_id, full_name, licence_number, licence_expiry, status) values ($1, 'Ready Driver', 'D1234567', '2031-03-02', 'approved') returning id",
      [renter],
    )).id;
    await db.query('insert into booking_drivers (booking_id, driver_id, is_primary) values ($1, $2, true)', [id, driver]);
    expect(await ready()).toBe(false); // no signed agreement yet
    const template = (await one<{ id: string }>("select id from agreement_templates where locale = 'ms'")).id;
    await db.query(
      "insert into agreements (booking_id, version, template_id, locale, title, rendered_body, details_hash, status) values ($1, 1, $2, 'ms', 't', 'b', 'h', 'signed')",
      [id, template],
    );
    expect(await ready()).toBe(true);
    // The licence must still be valid on the Kuala Lumpur return date (2 March 2031).
    await db.query("update drivers set licence_expiry = '2031-03-01' where id = $1", [driver]);
    expect(await ready()).toBe(false);
    await db.query("update drivers set licence_expiry = '2031-03-02' where id = $1", [driver]);
    expect(await ready()).toBe(true);

    await db.query("update bookings set handover_refused_at = now(), handover_refused_note = 'Lesen tidak sepadan' where id = $1", [id]);
    const refused = await asUser(db, userA, () => db.query('select handover_refused_note from host_bookings where id = $1', [id]));
    expect(refused.rows).toEqual([{ handover_refused_note: 'Lesen tidak sepadan' }]);
    const other = await asUser(db, userB, () => db.query('select 1 from host_bookings where id = $1', [id]));
    expect(other.rows).toEqual([]);
  });
});
