import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigrations, asUser, createHost, createTestDb, createUser } from './harness';

// Asia/Kuala_Lumpur is UTC+8 all year.
const at = (day: number, hour = 10) => new Date(Date.UTC(2031, 0, day, hour - 8)).toISOString();

async function setup(db: PGlite) {
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
  const model = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  const hostUser = await createUser(db, 'notes-host@example.test');
  const otherHostUser = await createUser(db, 'notes-other-host@example.test');
  const renter = await createUser(db, 'notes-renter@example.test');
  const admin = await createUser(db, 'notes-admin@example.test', true);
  const host = await createHost(db, hostUser);
  await createHost(db, otherHostUser);
  const car = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'N-LISTED', 'REG N-LISTED', 'listed', 12000, 20000) returning id`,
      [model, host],
    )
  ).id;
  const booking = (
    await one<{ id: string }>(
      `insert into bookings (reference, customer_name, customer_email, customer_phone, model_id, vehicle_id, renter_id,
         starts_at, ends_at, status, days, daily_rate_sen, rental_total_sen, deposit_sen)
       values ('BCR-NOTE01', 'Aina Test', 'notes-renter@example.test', '0123456789', $1, $2, $3, $4, $5, 'confirmed', 1, 12000, 12000, 20000)
       returning id`,
      [model, car, renter, at(3), at(4)],
    )
  ).id;
  return { one, hostUser, otherHostUser, renter, admin, host, booking };
}

describe('handover notes', () => {
  let db: PGlite;
  let s: Awaited<ReturnType<typeof setup>>;

  beforeAll(async () => {
    db = await createTestDb();
    s = await setup(db);
    await db.query("insert into handover_notes (booking_id, kind, note, created_by) values ($1, 'refused', 'Lesen tidak sepadan', $2)", [s.booking, s.hostUser]);
    await db.query("insert into handover_notes (booking_id, kind, note, created_by) values ($1, 'problem', 'Calar pada pintu', $2)", [s.booking, s.hostUser]);
  });

  const notesAs = async (user: string | null) =>
    (await asUser(db, user, () => db.query<{ kind: string; note: string }>('select kind, note from handover_notes where booking_id = $1 order by kind', [s.booking]))).rows;

  it('are read by the host who owns the booking and by admins', async () => {
    const expected = [
      { kind: 'problem', note: 'Calar pada pintu' },
      { kind: 'refused', note: 'Lesen tidak sepadan' },
    ];
    expect(await notesAs(s.hostUser)).toEqual(expected);
    expect(await notesAs(s.admin)).toEqual(expected);
  });

  it('are never read by the renter of the booking, another host or a visitor', async () => {
    expect(await notesAs(s.renter)).toEqual([]);
    expect(await notesAs(s.otherHostUser)).toEqual([]);
    await expect(notesAs(null)).rejects.toThrow(/permission denied/);
  });

  it('are not read by the host once their account is no longer approved', async () => {
    await db.query("update hosts set status = 'suspended' where id = $1", [s.host]);
    try {
      expect(await notesAs(s.hostUser)).toEqual([]);
    } finally {
      await db.query("update hosts set status = 'approved' where id = $1", [s.host]);
    }
  });

  it('are written only by the server', async () => {
    for (const user of [s.hostUser, s.renter, s.admin]) {
      await expect(
        asUser(db, user, () => db.query("insert into handover_notes (booking_id, kind, note) values ($1, 'refused', 'x')", [s.booking])),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it('stay when the account that wrote them is removed, with no author, and never stop that removal', async () => {
    const writer = await createUser(db, 'notes-writer@example.test');
    const { id } = (await db.query<{ id: string }>("insert into handover_notes (booking_id, kind, note, created_by) values ($1, 'problem', 'Tayar pancit', $2) returning id", [s.booking, writer])).rows[0];
    await db.query('delete from auth.users where id = $1', [writer]);
    expect(await s.one('select note, created_by from handover_notes where id = $1', [id])).toEqual({ note: 'Tayar pancit', created_by: null });
  });

  it('are refused or problem notes only', async () => {
    await expect(db.query("insert into handover_notes (booking_id, kind, note) values ($1, 'other', 'x')", [s.booking])).rejects.toThrow(/check constraint/);
    await expect(db.query("insert into handover_notes (booking_id, kind, note) values ($1, 'refused', null)", [s.booking])).rejects.toThrow(/null value/);
  });
});

describe('the move to handover notes', () => {
  it('copies the old notes over and blanks them on the booking and the handover the renter reads', async () => {
    const db = await createTestDb({ before: '20261205000400' });
    const s = await setup(db);
    await db.query("update bookings set handover_refused_at = $2, handover_refused_note = 'Lesen tidak sepadan' where id = $1", [s.booking, at(2)]);
    await db.query(
      "insert into handovers (booking_id, kind, mileage_km, fuel_eighths, problem, problem_note, recorded_by, completed_at) values ($1, 'return', 100, 8, true, 'Calar pada pintu', $2, $3)",
      [s.booking, s.hostUser, at(4)],
    );
    await db.query("insert into handovers (booking_id, kind, mileage_km, fuel_eighths) values ($1, 'pickup', 90, 8)", [s.booking]);

    await applyMigrations(db, { from: '20261205000400' });

    const notes = await db.query('select kind, note, created_by, created_at from handover_notes where booking_id = $1 order by kind', [s.booking]);
    expect(notes.rows).toEqual([
      { kind: 'problem', note: 'Calar pada pintu', created_by: s.hostUser, created_at: new Date(at(4)) },
      { kind: 'refused', note: 'Lesen tidak sepadan', created_by: null, created_at: new Date(at(2)) },
    ]);
    expect(await s.one('select handover_refused_at, handover_refused_note from bookings where id = $1', [s.booking])).toEqual({
      handover_refused_at: new Date(at(2)),
      handover_refused_note: null,
    });
    const handovers = await db.query('select kind, problem, problem_note from handovers where booking_id = $1 order by kind', [s.booking]);
    expect(handovers.rows).toEqual([
      { kind: 'pickup', problem: false, problem_note: '' },
      { kind: 'return', problem: true, problem_note: '' },
    ]);
    // What the renter reads now holds no note.
    const seen = await asUser(db, s.renter, () => db.query('select b.handover_refused_note, h.problem_note from bookings b join handovers h on h.booking_id = b.id where b.id = $1', [s.booking]));
    expect(seen.rows).toEqual([
      { handover_refused_note: null, problem_note: '' },
      { handover_refused_note: null, problem_note: '' },
    ]);
  });
});
