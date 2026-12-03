import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDb, MIGRATIONS_DIR } from './harness';

const FILE = '20261203000800_agreement_host_drafts.sql';
const MONEY_FILE = '20261204000600_agreement_money_drafts.sql';

type Template = { locale: string; version: number; status: string; body: string };
const templates = async (db: Awaited<ReturnType<typeof createTestDb>>) =>
  (await db.query<Template>('select locale, version, status, body from agreement_templates order by locale, version')).rows;

describe('agreement drafts that name the host', () => {
  it('adds one draft per language that names the host and the platform', async () => {
    const db = await createTestDb();
    const rows = await templates(db);
    for (const locale of ['ms', 'en']) {
      const added = rows.filter((t) => t.locale === locale && t.version === 2);
      expect(added, locale).toHaveLength(1);
      expect(added[0].status).toBe('draft');
      expect(added[0].body).toContain('{{host_name}}');
      expect(added[0].body).toContain('{{platform_name}}');
      expect(added[0].body).not.toContain('{{company_name}}');
      // Every other placeholder of the starter text is still there.
      for (const name of ['renter_name', 'renter_id_number', 'booking_reference', 'vehicle_name', 'registration_no', 'pickup_at', 'return_at', 'days', 'daily_rate', 'rental_total', 'deposit', 'drivers', 'cancellation_terms']) {
        expect(added[0].body, `${locale} ${name}`).toContain(`{{${name}}}`);
      }
    }
    expect(rows.find((t) => t.locale === 'en' && t.version === 2)?.body).toContain('used to manage your rentals on this platform');
    expect(rows.some((t) => t.status === 'published')).toBe(false);
    await db.close();
  });

  it('takes the next free version, leaves published and older rows alone, and publishes nothing', async () => {
    const db = await createTestDb({ skip: [FILE, MONEY_FILE] });
    await db.exec(`
      update agreement_templates set status = 'archived' where locale = 'ms' and version = 1;
      insert into agreement_templates (locale, version, title, body, status, published_at)
        values ('ms', 2, 'Published', 'Antara {{company_name}}', 'published', now()),
               ('ms', 3, 'Archived', 'Old', 'archived', now());
      update agreement_templates set status = 'published', published_at = now() where locale = 'en' and version = 1;
    `);
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8'));
    const after = await templates(db);

    expect(after.filter((t) => t.status === 'draft' && t.body.includes('{{host_name}}')).map((t) => [t.locale, t.version])).toEqual([['en', 2], ['ms', 4]]);
    // Everything that was there is unchanged.
    for (const row of before) expect(after).toContainEqual(row);
    expect(after).toHaveLength(before.length + 2);
    expect(after.filter((t) => t.status === 'published').map((t) => [t.locale, t.version])).toEqual([['en', 1], ['ms', 2]]);
    await db.close();
  });

  it('stores the same text whether the file was checked out with LF or CRLF line endings', async () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8').replace(/\r\n/g, '\n');
    const bodies = async (text: string) => {
      const db = await createTestDb({ skip: [FILE, MONEY_FILE] });
      await db.exec(text);
      const rows = (await templates(db)).filter((t) => t.body.includes('{{host_name}}'));
      await db.close();
      return rows;
    };
    const lf = await bodies(sql);
    const crlf = await bodies(sql.replace(/\n/g, '\r\n'));
    expect(lf).toHaveLength(2);
    expect(crlf).toEqual(lf);
    for (const row of crlf) {
      expect(row.body, row.locale).not.toContain('\r');
      expect(row.body, row.locale).toMatch(/^## 1\. /);
      expect(row.body, row.locale).not.toMatch(/\n$/);
    }
  });

  it('does nothing when a template for that language already names the host', async () => {
    const db = await createTestDb();
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8'));
    expect(await templates(db)).toEqual(before);
    await db.close();
  });
});

describe('agreement drafts that describe the online deposit', () => {
  it('adds one draft per language with the service fee and the total paid, and publishes nothing', async () => {
    const db = await createTestDb();
    const rows = await templates(db);
    for (const locale of ['ms', 'en']) {
      const added = rows.filter((t) => t.locale === locale && t.body.includes('{{total_paid}}'));
      expect(added, locale).toHaveLength(1);
      expect(added[0].version).toBe(3);
      expect(added[0].status).toBe('draft');
      expect(added[0].body).toContain('{{service_fee}}');
      expect(added[0].body).toContain('{{host_name}}');
      expect(added[0].body).toContain('{{platform_name}}');
      for (const name of ['renter_name', 'renter_id_number', 'booking_reference', 'vehicle_name', 'registration_no', 'pickup_at', 'return_at', 'days', 'daily_rate', 'rental_total', 'deposit', 'drivers', 'cancellation_terms']) {
        expect(added[0].body, `${locale} ${name}`).toContain(`{{${name}}}`);
      }
    }
    expect(rows.find((t) => t.locale === 'en' && t.body.includes('{{total_paid}}'))?.body).toContain('paid online with the rental charge');
    expect(rows.find((t) => t.locale === 'ms' && t.body.includes('{{total_paid}}'))?.body).toContain('dibayar secara dalam talian bersama caj sewa');
    expect(rows.some((t) => t.status === 'published')).toBe(false);
    await db.close();
  });

  it('keeps the host-naming drafts and the starter as they were', async () => {
    const db = await createTestDb({ skip: [MONEY_FILE] });
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, MONEY_FILE), 'utf8'));
    const after = await templates(db);
    for (const row of before) expect(after).toContainEqual(row);
    expect(after).toHaveLength(before.length + 2);
    await db.close();
  });

  it('takes the next free version, leaves published and older rows alone, and publishes nothing', async () => {
    const db = await createTestDb({ skip: [MONEY_FILE] });
    await db.exec(`
      update agreement_templates set status = 'published', published_at = now() where locale = 'ms' and version = 2;
      insert into agreement_templates (locale, version, title, body, status, published_at) values ('en', 7, 'Archived', 'Old', 'archived', now());
    `);
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, MONEY_FILE), 'utf8'));
    const after = await templates(db);
    expect(after.filter((t) => t.body.includes('{{total_paid}}')).map((t) => [t.locale, t.version, t.status])).toEqual([['en', 8, 'draft'], ['ms', 3, 'draft']]);
    for (const row of before) expect(after).toContainEqual(row);
    expect(after.filter((t) => t.status === 'published').map((t) => [t.locale, t.version])).toEqual([['ms', 2]]);
    await db.close();
  });

  it('adds nothing a second time, and nothing for a language that already has the total paid', async () => {
    const db = await createTestDb();
    const sql = readFileSync(join(MIGRATIONS_DIR, MONEY_FILE), 'utf8');
    const before = await templates(db);
    await db.exec(sql);
    expect(await templates(db)).toEqual(before);
    await db.close();

    const own = await createTestDb({ skip: [MONEY_FILE] });
    await own.exec(`insert into agreement_templates (locale, version, title, body, status) values ('en', 3, 'Mine', 'Total {{total_paid}}', 'draft')`);
    const owned = await templates(own);
    await own.exec(sql);
    const after = await templates(own);
    // English is left alone; only Malay gets a draft.
    expect(after).toHaveLength(owned.length + 1);
    expect(after.filter((t) => t.locale === 'en')).toEqual(owned.filter((t) => t.locale === 'en'));
    await own.close();
  });

  it('stores the same text whether the file was checked out with LF or CRLF line endings', async () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, MONEY_FILE), 'utf8').replace(/\r\n/g, '\n');
    const bodies = async (text: string) => {
      const db = await createTestDb({ skip: [MONEY_FILE] });
      await db.exec(text);
      const rows = (await templates(db)).filter((t) => t.body.includes('{{total_paid}}'));
      await db.close();
      return rows;
    };
    const lf = await bodies(sql);
    const crlf = await bodies(sql.replace(/\n/g, '\r\n'));
    expect(lf).toHaveLength(2);
    expect(crlf).toEqual(lf);
    for (const row of crlf) {
      expect(row.body, row.locale).not.toContain('\r');
      expect(row.body, row.locale).toMatch(/^## 1\. /);
      expect(row.body, row.locale).not.toMatch(/\n$/);
    }
  });

  it('contains nothing the production connector refuses', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, MONEY_FILE), 'utf8');
    expect(sql).not.toMatch(/drop\s+(function|constraint|index)/i);
    expect(sql).not.toMatch(/delete/i);
  });
});
