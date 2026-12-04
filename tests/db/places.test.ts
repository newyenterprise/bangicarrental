import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let car: string;

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

beforeAll(async () => {
  db = await createTestDb();
  const serena = (await one<{ id: string }>("select id from vehicle_models where slug = 'nissan-serena'")).id;
  const host = await createHost(db, await createUser(db, 'places-host@example.test'));
  car = (
    await one<{ id: string }>(
      `insert into vehicles (model_id, host_id, label, registration_no, listing_status, daily_rate_sen, deposit_sen, area, address, postcode)
       values ($1, $2, 'P-LISTED', 'PLC 1', 'listed', 20000, 30000, 'Bandar Baru Bangi', '1 Jalan Rahsia', '43650') returning id`,
      [serena, host],
    )
  ).id;
});

describe('handover places', () => {
  it('gives the settings the starting caps and empty KLIA instructions', async () => {
    const s = await one(
      `select klia_fee_cap_sen, delivery_base_fee_cap_sen, delivery_per_km_cap_sen, delivery_max_km_cap,
              klia_t1_instructions_ms, klia_t1_instructions_en, klia_t2_instructions_ms, klia_t2_instructions_en
       from app_settings where id = 1`,
    );
    expect(s).toEqual({
      klia_fee_cap_sen: 8000,
      delivery_base_fee_cap_sen: 3000,
      delivery_per_km_cap_sen: 200,
      delivery_max_km_cap: 50,
      klia_t1_instructions_ms: '',
      klia_t1_instructions_en: '',
      klia_t2_instructions_ms: '',
      klia_t2_instructions_en: '',
    });
  });

  it('starts every car with KLIA and address delivery off and no home location', async () => {
    const v = await one(
      'select klia_enabled, klia_fee_sen, delivery_enabled, delivery_base_fee_sen, delivery_per_km_sen, delivery_max_km, home_lat, home_lng from vehicles where id = $1',
      [car],
    );
    expect(v).toEqual({
      klia_enabled: false,
      klia_fee_sen: 0,
      delivery_enabled: false,
      delivery_base_fee_sen: 0,
      delivery_per_km_sen: 0,
      delivery_max_km: 0,
      home_lat: null,
      home_lng: null,
    });
  });

  it('refuses a negative fee, a distance over 300 km and a cap out of range', async () => {
    await expect(db.query('update vehicles set klia_fee_sen = -1 where id = $1', [car])).rejects.toThrow();
    await expect(db.query('update vehicles set delivery_per_km_sen = -1 where id = $1', [car])).rejects.toThrow();
    await expect(db.query('update vehicles set delivery_max_km = 301 where id = $1', [car])).rejects.toThrow();
    await expect(db.query('update app_settings set klia_fee_cap_sen = 100001 where id = 1')).rejects.toThrow();
    await expect(db.query('update app_settings set delivery_per_km_cap_sen = 10001 where id = 1')).rejects.toThrow();
    await expect(db.query('update app_settings set delivery_max_km_cap = 0 where id = 1')).rejects.toThrow();
  });

  it('shows the place options on public_vehicles, at the end, and never the home location', async () => {
    await db.query(
      `update vehicles set klia_enabled = true, klia_fee_sen = 5000, delivery_enabled = true, delivery_base_fee_sen = 1000,
         delivery_per_km_sen = 150, delivery_max_km = 20, home_lat = 2.9553, home_lng = 101.7776 where id = $1`,
      [car],
    );
    const { rows: columns } = await db.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'public_vehicles' order by ordinal_position",
    );
    const names = columns.map((c) => c.column_name);
    expect(names.slice(-7)).toEqual(['is_community', 'klia_enabled', 'klia_fee_sen', 'delivery_enabled', 'delivery_base_fee_sen', 'delivery_per_km_sen', 'delivery_max_km']);
    expect(names).not.toContain('home_lat');
    expect(names).not.toContain('home_lng');
    const row = await asUser(db, null, () =>
      one('select klia_enabled, klia_fee_sen, delivery_enabled, delivery_base_fee_sen, delivery_per_km_sen, delivery_max_km from public_vehicles where id = $1', [car]),
    );
    expect(row).toEqual({ klia_enabled: true, klia_fee_sen: 5000, delivery_enabled: true, delivery_base_fee_sen: 1000, delivery_per_km_sen: 150, delivery_max_km: 20 });
  });

  it('keeps the home location away from visitors', async () => {
    await expect(asUser(db, null, () => db.query('select home_lat from vehicles where id = $1', [car]))).rejects.toThrow(/permission denied/);
  });
});
