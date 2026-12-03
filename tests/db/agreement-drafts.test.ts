import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDb, MIGRATIONS_DIR } from './harness';

const FILE = '20261203000800_agreement_host_drafts.sql';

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
    const db = await createTestDb({ skip: [FILE] });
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
      const db = await createTestDb({ skip: [FILE] });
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
