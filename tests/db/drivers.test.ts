import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigrations, asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let serena: string;
let unit: string;
let renter: string;
let otherRenter: string;
let hostUser: string;
let admin: string;
let hostCar: string;
// A paid booking on the community host's car, and its linked driver.
let bookingId: string;
let hostBooking: string;
let driverId: string;

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();

type HoldResult = { booking_id: string; reference: string; quote: { total_sen: number } };

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

async function hold(vehicle: string, start: string, end: string, email: string, renterId: string | null) {
  const { rows } = await db.query<{ r: HoldResult }>(
    'select public.create_vehicle_hold($1,$2,$3,$4,$5,$6,$7,$8) as r',
    [vehicle, start, end, 'Aina Test', email, '0123456789', 'ms', renterId],
  );
  return rows[0].r;
}

/** Marks a hold paid through record_payment_success and returns the booking id. */
async function paid(h: HoldResult) {
  const session = `cs_${h.reference}`;
  const r = await one<{ r: string }>('select public.record_payment_success($1,$2,$3,$4) as r', [
    h.booking_id, session, `pi_${session}`, h.quote.total_sen,
  ]);
  expect(r.r).toBe('paid');
  return h.booking_id;
}

beforeAll(async () => {
  db = await createTestDb();
  serena = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  unit = (await one<{ id: string }>('select id from vehicles where model_id = $1', [serena])).id;
  renter = await createUser(db, 'drv-renter@example.test');
  otherRenter = await createUser(db, 'drv-other@example.test');
  hostUser = await createUser(db, 'drv-host@example.test');
  admin = await createUser(db, 'drv-admin@example.test', true);
  const hostId = await createHost(db, hostUser);
  hostCar = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'DRV-CAR', 'REG DRV-CAR', 'listed', 20000, 30000) returning id`,
      [serena, hostId],
    )
  ).id;
  await db.query('update app_settings set community_bookings_enabled = true');
  // Returned on 4 January 2031 (Kuala Lumpur).
  bookingId = await paid(await hold(hostCar, at(3), at(4), 'drv-other@example.test', otherRenter));
  hostBooking = bookingId;
  driverId = (await one<{ driver_id: string }>('select driver_id from booking_drivers where booking_id = $1', [bookingId])).driver_id;
});

describe('account drivers', () => {
  it('reuses the renter\'s own driver on a second paid booking', async () => {
    const a = await paid(await hold(unit, at(3), at(4), 'r@example.test', renter));
    const b = await paid(await hold(unit, at(6), at(7), 'r@example.test', renter));
    const rows = (await db.query<{ driver_id: string }>('select driver_id from booking_drivers where booking_id in ($1,$2) and is_primary', [a, b])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0].driver_id).toBe(rows[1].driver_id);
    expect((await one<{ n: number }>('select count(*)::int as n from drivers where owner_id = $1', [renter])).n).toBe(1);
    // the first booking's driver keeps pointing at it, so today's booking pages still find it
    const driver = await one('select booking_id, is_primary, is_self from drivers where owner_id = $1', [renter]);
    expect(driver).toEqual({ booking_id: a, is_primary: true, is_self: true });
  });

  it('is ready only when every linked driver is approved with a licence covering the return date', async () => {
    const ready = async () => (await one<{ r: boolean }>('select public.booking_drivers_ready($1) as r', [bookingId])).r;
    expect(await ready()).toBe(false);
    await db.query("update drivers set status = 'approved', licence_expiry = '2031-01-03' where id = $1", [driverId]); // returns 4 Jan 2031
    expect(await ready()).toBe(false);
    await db.query("update drivers set licence_expiry = '2031-01-04' where id = $1", [driverId]);
    expect(await ready()).toBe(true);
  });

  it('is not ready without a linked driver, or while a second linked driver is unapproved', async () => {
    expect((await one<{ r: boolean }>('select public.booking_drivers_ready($1) as r', [crypto.randomUUID()])).r).toBe(false);
    const second = (
      await one<{ id: string }>(
        `insert into drivers (owner_id, full_name, licence_expiry, status) values ($1, 'Second Driver', '2035-01-01', 'submitted') returning id`,
        [otherRenter],
      )
    ).id;
    await db.query('insert into booking_drivers (booking_id, driver_id) values ($1, $2)', [bookingId, second]);
    const ready = async () => (await one<{ r: boolean }>('select public.booking_drivers_ready($1) as r', [bookingId])).r;
    expect(await ready()).toBe(false);
    await db.query("update drivers set status = 'approved' where id = $1", [second]);
    expect(await ready()).toBe(true);
    await db.query('delete from booking_drivers where driver_id = $1', [second]);
  });

  it('keeps one primary driver per booking', async () => {
    const extra = (await one<{ id: string }>("insert into drivers (owner_id, full_name) values ($1, 'Extra') returning id", [otherRenter])).id;
    await expect(
      db.query('insert into booking_drivers (booking_id, driver_id, is_primary) values ($1, $2, true)', [bookingId, extra]),
    ).rejects.toThrow(/booking_drivers_one_primary/);
    // the same driver can be primary on several bookings
    const again = await paid(await hold(hostCar, at(12), at(13), 'drv-other@example.test', otherRenter));
    expect((await one<{ same: boolean }>('select driver_id = $2 as same from booking_drivers where booking_id = $1 and is_primary', [again, driverId])).same).toBe(true);
  });

  it('keeps a guest booking\'s driver unowned, linked to the booking and readable by admins only', async () => {
    const guest = await paid(await hold(unit, at(9), at(10), 'guest@example.test', null));
    const d = await one<{ id: string; owner_id: string | null; is_self: boolean; is_primary: boolean; booking_id: string }>(
      'select d.id, d.owner_id, d.is_self, d.is_primary, d.booking_id from booking_drivers bd join drivers d on d.id = bd.driver_id where bd.booking_id = $1 and bd.is_primary',
      [guest],
    );
    expect(d).toMatchObject({ owner_id: null, is_self: false, is_primary: true, booking_id: guest });
    for (const user of [renter, otherRenter, hostUser]) {
      const rows = await asUser(db, user, () => db.query('select id from drivers where id = $1', [d.id]));
      expect(rows.rows).toHaveLength(0);
    }
    const asAdmin = await asUser(db, admin, () => db.query('select id from drivers where id = $1', [d.id]));
    expect(asAdmin.rows).toHaveLength(1);
  });

  it('links a booking\'s driver only once, however often the payment is replayed', async () => {
    const h = await hold(unit, at(15), at(16), 'replay@example.test', renter);
    const id = await paid(h);
    await db.query('select public.record_payment_success($1,$2,$3,$4)', [id, 'cs_replay_again', 'pi_replay_again', h.quote.total_sen]);
    expect((await db.query('select 1 from booking_drivers where booking_id = $1', [id])).rows).toHaveLength(1);
    expect((await one<{ n: number }>('select public.link_self_driver($1) is not null as n', [id])).n).toBe(true);
    expect((await db.query('select 1 from booking_drivers where booking_id = $1', [id])).rows).toHaveLength(1);
  });

  it('shows a host the driver\'s name, verified mark, last four licence characters and licence country only', async () => {
    await db.query("update drivers set status = 'approved', licence_number = 'D1234321', licence_country = 'GB', nationality = 'MY' where id = $1", [driverId]);
    const r = await asUser(db, hostUser, () => db.query('select * from host_booking_drivers where booking_id = $1', [hostBooking]));
    expect(r.rows).toEqual([{ booking_id: hostBooking, full_name: 'Aina Test', is_primary: true, verified: true, licence_last4: '4321', licence_country: 'GB' }]);
    await db.query("update drivers set status = 'submitted' where id = $1", [driverId]);
    const unverified = await asUser(db, hostUser, () => db.query('select verified from host_booking_drivers where booking_id = $1', [hostBooking]));
    expect(unverified.rows).toEqual([{ verified: false }]);
    const direct = await asUser(db, hostUser, () => db.query('select id from drivers'));
    expect(direct.rows).toHaveLength(0);
    const docs = await asUser(db, hostUser, () => db.query('select id from documents'));
    expect(docs.rows).toHaveLength(0);
    const links = await asUser(db, hostUser, () => db.query('select booking_id from booking_drivers'));
    expect(links.rows).toHaveLength(0);
  });

  it('shows a host no drivers of other hosts\' bookings and a visitor nothing', async () => {
    const other = await asUser(db, renter, () => db.query('select * from host_booking_drivers'));
    expect(other.rows).toHaveLength(0);
    await asUser(db, null, async () => {
      await expect(db.query('select * from host_booking_drivers')).rejects.toThrow(/permission denied/);
    });
  });

  it('exposes only the six agreed columns, the licence country last', async () => {
    const { rows } = await db.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = 'host_booking_drivers' order by ordinal_position",
    );
    expect(rows.map((c) => c.column_name)).toEqual(['booking_id', 'full_name', 'is_primary', 'verified', 'licence_last4', 'licence_country']);
    const options = await one<{ reloptions: string[] }>("select reloptions from pg_class where relname = 'host_booking_drivers'");
    expect(options.reloptions).toContain('security_barrier=true');
  });

  it('keeps the international driving permit a licence document, and the countries two capital letters', async () => {
    const insert = (kind: string, variant: string, path: string) =>
      db.query(
        "insert into documents (driver_id, kind, variant, storage_path, mime_type, size_bytes) values ($1, $2, $3, $4, 'image/jpeg', 1)",
        [driverId, kind, variant, path],
      );
    await expect(insert('identity', 'permit', 'drv/permit-id.jpg')).rejects.toThrow(/documents_permit_is_licence/);
    await expect(insert('licence', 'other', 'drv/permit-other.jpg')).rejects.toThrow(/check/);
    await insert('licence', 'permit', 'drv/permit.jpg');
    const doc = await one<{ kind: string; variant: string }>("select kind, variant from documents where storage_path = 'drv/permit.jpg'");
    expect(doc).toEqual({ kind: 'licence', variant: 'permit' });
    const plain = await one<{ variant: string }>(
      "insert into documents (driver_id, kind, storage_path, mime_type, size_bytes) values ($1, 'identity', 'drv/plain.jpg', 'image/jpeg', 1) returning variant",
      [driverId],
    );
    expect(plain.variant).toBe('main');
    await db.query("delete from documents where storage_path in ('drv/permit.jpg', 'drv/plain.jpg')");
    await expect(db.query("update drivers set nationality = 'my' where id = $1", [driverId])).rejects.toThrow(/check/);
    await expect(db.query("update drivers set licence_country = 'GBR' where id = $1", [driverId])).rejects.toThrow(/check/);
  });

  it('shows a renter only their own drivers and documents', async () => {
    const docDriver = (await one<{ id: string }>('select id from drivers where owner_id = $1', [renter])).id;
    await db.query(
      "insert into documents (driver_id, kind, storage_path, mime_type, size_bytes) values ($1, 'licence', 'drv/mine.jpg', 'image/jpeg', 1)",
      [docDriver],
    );
    await db.query(
      "insert into documents (driver_id, kind, storage_path, mime_type, size_bytes) values ($1, 'licence', 'drv/theirs.jpg', 'image/jpeg', 1)",
      [driverId],
    );
    const r = await asUser(db, renter, () => db.query<{ owner_id: string }>('select owner_id from drivers'));
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.owner_id === renter)).toBe(true);
    const docs = await asUser(db, renter, () => db.query<{ storage_path: string }>('select storage_path from documents'));
    expect(docs.rows).toEqual([{ storage_path: 'drv/mine.jpg' }]);
    const links = await asUser(db, renter, () => db.query<{ booking_id: string }>('select booking_id from booking_drivers'));
    expect(links.rows.length).toBeGreaterThan(0);
    expect(links.rows.every((x) => x.booking_id !== bookingId)).toBe(true);
    const decisions = await asUser(db, renter, () => db.query('select id from verification_decisions'));
    expect(decisions.rows).toHaveLength(0);
  });

  it('shows a renter the decisions on their own driver only, and admins everything', async () => {
    const mine = (await one<{ id: string }>('select id from drivers where owner_id = $1', [renter])).id;
    await db.query("insert into verification_decisions (driver_id, decision) values ($1, 'approved'), ($2, 'approved')", [mine, driverId]);
    const r = await asUser(db, renter, () => db.query<{ driver_id: string }>('select driver_id from verification_decisions'));
    expect(r.rows).toEqual([{ driver_id: mine }]);
    const all = await asUser(db, admin, () => db.query('select id from verification_decisions'));
    expect(all.rows).toHaveLength(2);
    const adminDocs = await asUser(db, admin, () => db.query('select id from documents'));
    expect(adminDocs.rows).toHaveLength(2);
  });

  it('lets no signed-in user write drivers, documents or links through the API', async () => {
    for (const sql of [
      "update drivers set status = 'approved'",
      'delete from documents',
      'delete from booking_drivers',
      'insert into booking_drivers (booking_id, driver_id) select id, gen_random_uuid() from bookings',
    ]) {
      await expect(asUser(db, renter, () => db.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
    await expect(asUser(db, renter, () => db.query('select public.link_self_driver($1)', [bookingId]))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, renter, () => db.query('select public.booking_drivers_ready($1)', [bookingId]))).rejects.toThrow(/permission denied/);
  });

  it('allows one self driver per account and one only with an owner', async () => {
    await expect(db.query("insert into drivers (owner_id, is_self) values ($1, true)", [renter])).rejects.toThrow(/drivers_one_self/);
    await expect(db.query('insert into drivers (is_self) values (true)')).rejects.toThrow(/drivers_self_has_owner/);
  });

  it('refuses to delete a driver that is still linked to a booking', async () => {
    await expect(db.query('delete from drivers where id = $1', [driverId])).rejects.toThrow();
  });
});

describe('nationality and licence country backfill', () => {
  it('marks only MyKad drivers as Malaysian with a Malaysian licence', async () => {
    const MIGRATION = '20261206000500';
    const old = await createTestDb({ before: MIGRATION });
    const owner = await createUser(old, 'backfill-drv@example.test');
    const add = async (idType: string, name: string) =>
      (await old.query<{ id: string }>('insert into drivers (owner_id, id_type, full_name) values ($1, $2, $3) returning id', [owner, idType, name])).rows[0].id;
    const mykad = await add('mykad', 'MyKad Driver');
    const passport = await add('passport', 'Passport Driver');

    await applyMigrations(old, { from: MIGRATION });

    const row = async (id: string) =>
      (await old.query('select nationality, licence_country, permit_waived_at from drivers where id = $1', [id])).rows[0];
    expect(await row(mykad)).toEqual({ nationality: 'MY', licence_country: 'MY', permit_waived_at: null });
    expect(await row(passport)).toEqual({ nationality: null, licence_country: null, permit_waived_at: null });
    await old.close();
  });
});

describe('deleting a booking', () => {
  const addDocument = (driver: string, path: string) =>
    db.query("insert into documents (driver_id, kind, storage_path, mime_type, size_bytes) values ($1, 'licence', $2, 'image/jpeg', 1)", [driver, path]);
  const exists = async (table: string, id: string) => (await db.query(`select 1 from ${table} where id = $1`, [id])).rows.length === 1;

  it('keeps a renter driver, documents and link to a later booking when the first booking is deleted', async () => {
    const who = await createUser(db, 'del-two@example.test');
    const first = await paid(await hold(unit, at(24), at(25), 'del-two@example.test', who));
    const second = await paid(await hold(unit, at(27), at(28), 'del-two@example.test', who));
    const driver = (await one<{ id: string }>('select id from drivers where owner_id = $1', [who])).id;
    await addDocument(driver, 'del/two.jpg');
    await db.query("insert into verification_decisions (booking_id, driver_id, decision) values ($1, $2, 'approved')", [first, driver]);

    await db.query('delete from bookings where id = $1', [first]);

    expect(await one('select booking_id, owner_id from drivers where id = $1', [driver])).toEqual({ booking_id: null, owner_id: who });
    expect((await db.query('select 1 from documents where driver_id = $1', [driver])).rows).toHaveLength(1);
    expect((await db.query('select 1 from verification_decisions where driver_id = $1', [driver])).rows).toHaveLength(1);
    expect((await db.query('select booking_id from booking_drivers where driver_id = $1', [driver])).rows).toEqual([{ booking_id: second }]);
  });

  it('keeps an owned driver and its documents when its only booking is deleted', async () => {
    const who = await createUser(db, 'del-one@example.test');
    const only = await paid(await hold(unit, at(30), at(31), 'del-one@example.test', who));
    const driver = (await one<{ id: string }>('select id from drivers where owner_id = $1', [who])).id;
    await addDocument(driver, 'del/one.jpg');
    await db.query('delete from bookings where id = $1', [only]);
    expect(await exists('drivers', driver)).toBe(true);
    expect((await db.query('select 1 from documents where driver_id = $1', [driver])).rows).toHaveLength(1);
    expect((await db.query('select 1 from booking_drivers where driver_id = $1', [driver])).rows).toHaveLength(0);
  });

  it('removes the unowned driver of a guest booking and its documents with the booking', async () => {
    const guest = await paid(await hold(unit, at(33), at(34), 'del-guest@example.test', null));
    const driver = (await one<{ driver_id: string }>('select driver_id from booking_drivers where booking_id = $1', [guest])).driver_id;
    await addDocument(driver, 'del/guest.jpg');
    await db.query('delete from bookings where id = $1', [guest]);
    expect(await exists('drivers', driver)).toBe(false);
    expect((await db.query("select 1 from documents where storage_path = 'del/guest.jpg'")).rows).toHaveLength(0);
  });

  it('keeps an unowned driver that is still linked to another booking', async () => {
    const guest = await paid(await hold(unit, at(36), at(37), 'del-shared@example.test', null));
    const other = await paid(await hold(unit, at(39), at(40), 'del-shared2@example.test', null));
    const driver = (await one<{ driver_id: string }>('select driver_id from booking_drivers where booking_id = $1', [guest])).driver_id;
    await db.query('insert into booking_drivers (booking_id, driver_id) values ($1, $2)', [other, driver]);
    await db.query('delete from bookings where id = $1', [guest]);
    expect(await exists('drivers', driver)).toBe(true);
    await db.query('delete from bookings where id = $1', [other]);
    expect(await exists('drivers', driver)).toBe(false);
  });
});

describe('who is told about a paid booking', () => {
  const mailFor = async (id: string) =>
    (await db.query<{ template: string; to_email: string }>(
      "select template, to_email from email_outbox where booking_id = $1 and template in ('host_booking_paid', 'admin_booking_paid') order by template",
      [id],
    )).rows;

  it('tells the admin and the host about a community host\'s car', async () => {
    expect(await mailFor(bookingId)).toEqual([
      { template: 'admin_booking_paid', to_email: 'admin' },
      { template: 'host_booking_paid', to_email: 'host' },
    ]);
  });

  it('tells only the admin about the business host\'s own car', async () => {
    const id = await paid(await hold(unit, at(20), at(21), 'biz@example.test', renter));
    expect(await mailFor(id)).toEqual([{ template: 'admin_booking_paid', to_email: 'admin' }]);
  });
});
