import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDb, MIGRATIONS_DIR } from './harness';

const FILE = '20261203000800_agreement_host_drafts.sql';
const MONEY_FILE = '20261204000600_agreement_money_drafts.sql';
const PLACE_FILE = '20261206000400_agreement_place_drafts.sql';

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
    const db = await createTestDb({ skip: [FILE, MONEY_FILE, PLACE_FILE] });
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
      const db = await createTestDb({ skip: [FILE, MONEY_FILE, PLACE_FILE] });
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
    const db = await createTestDb({ skip: [PLACE_FILE] });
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
    const db = await createTestDb({ skip: [MONEY_FILE, PLACE_FILE] });
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, MONEY_FILE), 'utf8'));
    const after = await templates(db);
    for (const row of before) expect(after).toContainEqual(row);
    expect(after).toHaveLength(before.length + 2);
    await db.close();
  });

  it('takes the next free version, leaves published and older rows alone, and publishes nothing', async () => {
    const db = await createTestDb({ skip: [MONEY_FILE, PLACE_FILE] });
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

    const own = await createTestDb({ skip: [MONEY_FILE, PLACE_FILE] });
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
      const db = await createTestDb({ skip: [MONEY_FILE, PLACE_FILE] });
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

describe('agreement drafts that name the places', () => {
  const PLACES = ['{{pickup_place}}', '{{return_place}}', '{{delivery_fees}}'];
  const hasPlaces = (t: Template) => PLACES.every((p) => t.body.includes(p));

  it('adds one draft per language, at the next version, copying the newest text and adding the places clause', async () => {
    const db = await createTestDb();
    const rows = await templates(db);
    for (const locale of ['ms', 'en']) {
      const ofLocale = rows.filter((t) => t.locale === locale);
      const added = ofLocale.filter(hasPlaces);
      expect(added, locale).toHaveLength(1);
      expect(added[0].status).toBe('draft');
      expect(added[0].version).toBe(Math.max(...ofLocale.map((t) => t.version)));
      // Everything the newest version before it had is still there.
      const previous = ofLocale.find((t) => t.version === added[0].version - 1)!;
      for (const name of previous.body.match(/\{\{\w+\}\}/g) ?? []) expect(added[0].body, `${locale} ${name}`).toContain(name);
      expect(added[0].body).toContain('{{total_paid}}');
      expect(added[0].body).toContain('{{host_name}}');
      expect(added[0].body, locale).toMatch(/^## 1\. /);
      expect(added[0].body).not.toContain('\r');
    }
    const ms = rows.find((t) => t.locale === 'ms' && hasPlaces(t))!.body;
    const en = rows.find((t) => t.locale === 'en' && hasPlaces(t))!.body;
    expect(ms).toContain('Tempat pengambilan dan pemulangan');
    expect(ms).toContain('dibayar secara dalam talian bersama caj sewa');
    expect(ms).toContain('dipulangkan sepenuhnya');
    expect(en).toContain('Pickup and return');
    expect(en).toContain('paid online with the rental charge');
    expect(en).toContain('go to the Owner in full');
    expect(en).toContain('refunded to the Renter in full');
    // The clause sits after the rental period and before the charges.
    expect(en.indexOf('## 3. Rental period')).toBeLessThan(en.indexOf('Pickup and return'));
    expect(en.indexOf('Pickup and return')).toBeLessThan(en.indexOf('## 4. Rental charges'));
    expect(rows.some((t) => t.status === 'published')).toBe(false);
    await db.close();
  });

  it('adds nothing when run again', async () => {
    const db = await createTestDb();
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, PLACE_FILE), 'utf8'));
    expect(await templates(db)).toEqual(before);
    await db.close();
  });

  it('copies the newest published or draft version, leaves every row alone, and publishes nothing', async () => {
    const db = await createTestDb({ skip: [PLACE_FILE] });
    await db.exec(`
      update agreement_templates set status = 'published', published_at = now() where locale = 'ms' and version = 3;
      insert into agreement_templates (locale, version, title, body, status) values ('en', 9, 'Mine', 'Owner text {{total_paid}}', 'draft');
    `);
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, PLACE_FILE), 'utf8'));
    const after = await templates(db);
    for (const row of before) expect(after).toContainEqual(row);
    expect(after).toHaveLength(before.length + 2);
    const added = after.filter(hasPlaces);
    expect(added.map((t) => [t.locale, t.version, t.status])).toEqual([['en', 10, 'draft'], ['ms', 4, 'draft']]);
    // A body with no clause 4 gets the clause at the end.
    expect(added[0].body).toMatch(/^Owner text \{\{total_paid\}\}\n\n## /);
    expect(added[1].body.startsWith(before.find((t) => t.locale === 'ms' && t.version === 3)!.body.split('\n## 4. ')[0])).toBe(true);
    expect(after.filter((t) => t.status === 'published').map((t) => [t.locale, t.version])).toEqual([['ms', 3]]);
    await db.close();
  });

  it('adds nothing for a language that already has a template naming the pickup place', async () => {
    const db = await createTestDb({ skip: [PLACE_FILE] });
    await db.exec(`insert into agreement_templates (locale, version, title, body, status) values ('en', 4, 'Mine', 'At {{pickup_place}}', 'draft')`);
    const before = await templates(db);
    await db.exec(readFileSync(join(MIGRATIONS_DIR, PLACE_FILE), 'utf8'));
    const after = await templates(db);
    expect(after).toHaveLength(before.length + 1);
    expect(after.filter((t) => t.locale === 'en')).toEqual(before.filter((t) => t.locale === 'en'));
    await db.close();
  });

  it('stores the same text whether the file was checked out with LF or CRLF line endings', async () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, PLACE_FILE), 'utf8').replace(/\r\n/g, '\n');
    const bodies = async (text: string) => {
      const db = await createTestDb({ skip: [PLACE_FILE] });
      await db.exec(text);
      const rows = (await templates(db)).filter(hasPlaces);
      await db.close();
      return rows;
    };
    const lf = await bodies(sql);
    const crlf = await bodies(sql.replace(/\n/g, '\r\n'));
    expect(lf).toHaveLength(2);
    expect(crlf).toEqual(lf);
    for (const row of crlf) expect(row.body, row.locale).not.toContain('\r');
  });

  it('contains nothing the production connector refuses', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, PLACE_FILE), 'utf8');
    expect(sql).not.toMatch(/drop\s+(function|constraint|index)/i);
    expect(sql).not.toMatch(/delete/i);
    expect(sql).not.toMatch(/\bupdate\b/i);
  });
});
