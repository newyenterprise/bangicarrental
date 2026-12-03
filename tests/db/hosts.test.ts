import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, createHost, createTestDb, createUser } from './harness';

let db: PGlite;
let userA: string;
let userB: string;
let userC: string;
let hostA: string;
let hostB: string;
let hostC: string;

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

async function addDocument(hostId: string, userId: string, path: string) {
  await db.query(
    `insert into host_documents (host_id, kind, storage_path, mime_type, size_bytes, uploaded_by)
     values ($1, 'mykad', $2, 'image/jpeg', 1000, $3)`,
    [hostId, path, userId],
  );
}

beforeAll(async () => {
  db = await createTestDb();
  userA = await createUser(db, 'host-a@example.test');
  userB = await createUser(db, 'host-b@example.test');
  userC = await createUser(db, 'host-c@example.test');
  hostA = await createHost(db, userA);
  hostB = await createHost(db, userB);
  hostC = await createHost(db, userC, 'applied');
  await addDocument(hostA, userA, 'host-a/mykad.jpg');
  await addDocument(hostB, userB, 'host-b/mykad.jpg');
});

describe('hosts', () => {
  it('seeds one approved business host with no user and 0% commission', async () => {
    const { rows } = await db.query('select is_business, user_id, status, commission_pct::float as pct from hosts where is_business');
    expect(rows).toEqual([{ is_business: true, user_id: null, status: 'approved', pct: 0 }]);
  });

  it('copies the business host name from the settings', async () => {
    const h = await one<{ display_name: string; legal_name: string }>('select display_name, legal_name from hosts where is_business');
    const s = await one<{ display_name: string }>('select display_name from app_settings');
    expect(h.display_name).toBe(s.display_name);
    expect(h.legal_name).not.toBe('');
  });

  it('refuses a second business host and a host with neither user nor business flag', async () => {
    await expect(db.query('insert into hosts (is_business) values (true)')).rejects.toThrow();
    await expect(db.query('insert into hosts (is_business) values (false)')).rejects.toThrow();
  });

  it('refuses a resident host that is flagged as the business, and a second host for one user', async () => {
    await expect(db.query('insert into hosts (user_id, is_business) values ($1, true)', [userA])).rejects.toThrow();
    await expect(db.query('insert into hosts (user_id, is_business) values ($1, false)', [userA])).rejects.toThrow();
  });

  it('starts with the two Bangi postcodes and community bookings off', async () => {
    const s = await one<{ host_postcodes: string[]; community_bookings_enabled: boolean }>(
      'select host_postcodes, community_bookings_enabled from app_settings',
    );
    expect(s).toEqual({ host_postcodes: ['43000', '43650'], community_bookings_enabled: false });
  });

  it('starts with the host terms at version 1 and vehicles up to 10 years old', async () => {
    const s = await one<{ host_terms_version: number; host_terms_ms: string; host_terms_en: string; max_vehicle_age_years: number }>(
      'select host_terms_version, host_terms_ms, host_terms_en, max_vehicle_age_years from app_settings',
    );
    expect(s).toEqual({ host_terms_version: 1, host_terms_ms: '', host_terms_en: '', max_vehicle_age_years: 10 });
  });

  it('refuses an unknown host status and an unknown document kind', async () => {
    const userD = await createUser(db, 'host-d@example.test');
    await expect(db.query("insert into hosts (user_id, is_business, status) values ($1, false, 'banned')", [userD])).rejects.toThrow();
    await expect(
      db.query("insert into host_documents (host_id, kind, storage_path, mime_type, size_bytes) values ($1, 'selfie', 'x/y', 'image/jpeg', 1)", [hostA]),
    ).rejects.toThrow();
  });

  it('lets a host read only their own host row and documents', async () => {
    const seen = await asUser(db, userA, () => db.query<{ id: string }>('select id from hosts'));
    expect(seen.rows.map((r) => r.id)).toEqual([hostA]);
    const docs = await asUser(db, userA, () => db.query<{ host_id: string }>('select host_id from host_documents'));
    expect(docs.rows).toHaveLength(1);
    expect(docs.rows.every((r) => r.host_id === hostA)).toBe(true);
    const visitor = await asUser(db, null, () => db.query('select 1 from hosts').catch(() => ({ rows: [] })));
    expect(visitor.rows).toHaveLength(0);
  });

  it('lets an admin read every host and document', async () => {
    const admin = await createUser(db, 'admin@example.test', true);
    const hosts = await asUser(db, admin, () => db.query('select id from hosts'));
    expect(hosts.rows).toHaveLength(4);
    const docs = await asUser(db, admin, () => db.query('select id from host_documents'));
    expect(docs.rows).toHaveLength(2);
  });

  it('does not let a signed-in user write hosts or documents through the API', async () => {
    await expect(asUser(db, userA, () => db.query("update hosts set status = 'approved', commission_pct = 0 where user_id = $1", [userA]))).rejects.toThrow();
    await expect(asUser(db, userA, () => db.query('delete from host_documents'))).rejects.toThrow();
  });

  it('current_host_id is null until the host is approved', async () => {
    const r = await asUser(db, userC, () => db.query<{ c: string | null; m: string | null }>('select public.current_host_id() as c, public.my_host_id() as m'));
    expect(r.rows[0].c).toBeNull();
    expect(r.rows[0].m).toBe(hostC);
    const approved = await asUser(db, userB, () => db.query<{ c: string | null; m: string | null }>('select public.current_host_id() as c, public.my_host_id() as m'));
    expect(approved.rows[0]).toEqual({ c: hostB, m: hostB });
  });

  it('lets signed-in users, not visitors, call my_host_id', async () => {
    const { rows } = await db.query<{ anon: boolean; authed: boolean; service: boolean }>(
      `select has_function_privilege('anon', 'public.my_host_id()', 'execute') as anon,
              has_function_privilege('authenticated', 'public.my_host_id()', 'execute') as authed,
              has_function_privilege('service_role', 'public.my_host_id()', 'execute') as service`,
    );
    expect(rows[0]).toEqual({ anon: false, authed: true, service: true });
  });
});

describe('host storage buckets', () => {
  it('has a private host-documents bucket and a public listing-photos bucket', async () => {
    const { rows } = await db.query(
      "select id, public, file_size_limit::int as limit, allowed_mime_types from storage.buckets where id in ('host-documents','listing-photos') order by id",
    );
    expect(rows).toEqual([
      { id: 'host-documents', public: false, limit: 10485760, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'] },
      { id: 'listing-photos', public: true, limit: 5242880, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'] },
    ]);
  });
});
