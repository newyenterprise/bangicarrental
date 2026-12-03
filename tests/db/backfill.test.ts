import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { applyMigrations, createTestDb, createUser } from './harness';

// The rows a live database holds before this release's migrations, and what
// those migrations make of them.
const BRANCH = '20261203';

const one = async <T>(db: PGlite, sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
const modelId = async (db: PGlite, slug: string) => (await one<{ id: string }>(db, 'select id from vehicle_models where slug = $1', [slug])).id;

async function addUnit(db: PGlite, model: string, label: string, active: boolean) {
  return (
    await one<{ id: string }>(
      db,
      'insert into vehicles (model_id, label, registration_no, active) values ($1, $2, $3, $4) returning id',
      [model, label, `REG ${label}`, active],
    )
  ).id;
}

async function addBooking(db: PGlite, model: string, vehicle: string, reference: string, renter: string, day: number) {
  const starts = new Date(Date.UTC(2026, 10, day, 2)).toISOString();
  const ends = new Date(Date.UTC(2026, 10, day + 1, 2)).toISOString();
  return (
    await one<{ id: string }>(
      db,
      `insert into bookings (reference, renter_id, customer_name, customer_email, customer_phone, model_id, vehicle_id,
         starts_at, ends_at, status, payment_status, days, daily_rate_sen, rental_total_sen, deposit_sen, created_at)
       values ($1, $2, 'Aina Test', 'aina@example.test', '0123456789', $3, $4, $5, $6, 'confirmed', 'paid', 1, 35000, 35000, 50000, $5)
       returning id`,
      [reference, renter, model, vehicle, starts, ends],
    )
  ).id;
}

describe('listing backfill', () => {
  it('lists only the active cars of bookable car types', async () => {
    const db = await createTestDb({ before: BRANCH });
    const serena = await modelId(db, 'nissan-serena');
    const vellfire = await modelId(db, 'toyota-vellfire');
    // A preview type with a price: before this release its cars could not be booked.
    await db.query('update vehicle_models set daily_rate_sen = 40000 where id = $1', [vellfire]);
    const previewActive = await addUnit(db, vellfire, 'Vellfire 1', true);
    const bookableInactive = await addUnit(db, serena, 'Serena 2', false);
    const bookableActive = await addUnit(db, serena, 'Serena 3', true);

    await applyMigrations(db, { from: BRANCH });

    const status = async (id: string) => (await one<{ listing_status: string }>(db, 'select listing_status from vehicles where id = $1', [id])).listing_status;
    expect(await status(previewActive)).toBe('paused');
    expect(await status(bookableInactive)).toBe('paused');
    expect(await status(bookableActive)).toBe('listed');
    const shown = (await db.query<{ id: string }>('select id from public_vehicles')).rows.map((r) => r.id);
    expect(shown).toContain(bookableActive);
    expect(shown).not.toContain(previewActive);
    expect(shown).not.toContain(bookableInactive);
    await db.close();
  });
});

describe('account driver backfill', () => {
  it("makes the renter's approved driver their own even when a newer booking's driver is a draft", async () => {
    const db = await createTestDb({ before: BRANCH });
    const serena = await modelId(db, 'nissan-serena');
    const unit = (await one<{ id: string }>(db, 'select id from vehicles where model_id = $1', [serena])).id;
    const renter = await createUser(db, 'backfill-renter@example.test');
    const older = await addBooking(db, serena, unit, 'BCR-BACK01', renter, 1);
    const newer = await addBooking(db, serena, unit, 'BCR-BACK02', renter, 10);
    const approved = (
      await one<{ id: string }>(
        db,
        `insert into drivers (booking_id, is_primary, full_name, status, created_at)
         values ($1, true, 'Aina Test', 'approved', '2026-11-01T00:00:00Z') returning id`,
        [older],
      )
    ).id;
    const draft = (
      await one<{ id: string }>(
        db,
        `insert into drivers (booking_id, is_primary, full_name, status, created_at)
         values ($1, true, 'Aina Test', 'draft', '2026-11-10T00:00:00Z') returning id`,
        [newer],
      )
    ).id;

    await applyMigrations(db, { from: BRANCH });

    const drivers = (await db.query<{ id: string; owner_id: string; is_self: boolean }>('select id, owner_id, is_self from drivers order by created_at')).rows;
    expect(drivers).toEqual([
      { id: approved, owner_id: renter, is_self: true },
      { id: draft, owner_id: renter, is_self: false },
    ]);
    await db.close();
  });
});
