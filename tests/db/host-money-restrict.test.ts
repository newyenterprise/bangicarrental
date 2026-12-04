import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createHost, createTestDb, createUser } from './harness';

/**
 * supabase/manual/host_money_restrict.sql is run by hand on production (the connector declines DROP CONSTRAINT); the
 * migrations, the local stack and every other test leave the keys as they were. Here it runs on a database of its own.
 */
const MANUAL = readFileSync(join(process.cwd(), 'supabase', 'manual', 'host_money_restrict.sql'), 'utf8');

let db: PGlite;
let host: string;
let booking: string;

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

beforeAll(async () => {
  db = await createTestDb();
  const model = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  host = await createHost(db, await createUser(db, 'restrict-host@example.test'));
  const car = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen)
       values ($1, $2, 'M-LISTED', 'REG M-LISTED', 'listed', 12000, 20000) returning id`,
      [model, host],
    )
  ).id;
  booking = (
    await one<{ id: string }>(
      `insert into bookings (reference, customer_name, customer_email, customer_phone, model_id, vehicle_id,
         starts_at, ends_at, status, days, daily_rate_sen, rental_total_sen, deposit_sen)
       values ('BCR-MONEY1', 'Aina Test', 'restrict@example.test', '0123456789', $1, $2, '2031-01-03T02:00:00Z', '2031-01-04T02:00:00Z', 'confirmed', 1, 12000, 12000, 20000)
       returning id`,
      [model, car],
    )
  ).id;
  const payout = (await one<{ id: string }>("insert into host_payouts (host_id, amount_sen, reference) values ($1, 10800, 'TRF-1') returning id", [host])).id;
  await db.query("insert into host_ledger (host_id, booking_id, kind, amount_sen, payout_id, idempotency_key) values ($1, $2, 'earning', 10800, $3, 'earning:restrict')", [host, booking, payout]);
});

const deleteRule = async (constraint: string) =>
  (await one<{ rule: string }>("select confdeltype as rule from pg_constraint where conname = $1", [constraint])).rule;

describe('the hand-run script that keeps money rows with their booking and host', () => {
  it('starts from keys that remove the rows with their parent, as the migrations made them', async () => {
    expect(await deleteRule('host_ledger_booking_id_fkey')).toBe('c');
  });

  it('makes every key refuse instead, and can be run twice', async () => {
    await db.exec(MANUAL);
    await db.exec(MANUAL);
    for (const constraint of ['host_payouts_host_id_fkey', 'host_ledger_host_id_fkey', 'host_ledger_booking_id_fkey']) {
      expect(await deleteRule(constraint), constraint).toBe('r');
    }
  });

  it('then refuses to remove a booking or a host that has ledger rows or payouts, and keeps the rows', async () => {
    await expect(db.query('delete from bookings where id = $1', [booking])).rejects.toThrow(/foreign key/);
    await expect(db.query('delete from hosts where id = $1', [host])).rejects.toThrow(/foreign key/);
    expect((await one<{ n: number }>('select count(*)::int as n from host_ledger where host_id = $1', [host])).n).toBe(1);
    expect((await one<{ n: number }>('select count(*)::int as n from host_payouts where host_id = $1', [host])).n).toBe(1);
  });
});
