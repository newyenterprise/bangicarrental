import { expect, test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { expectNoHorizontalOverflow, serviceClient, signIn, testEmail } from './helpers';

/**
 * Becoming a host, through the real pages: a person applies with a MyKad and proof of address,
 * is refused with a postcode outside the Bangi list, applies again with a Bangi postcode, and the
 * admin approves the application. All records use *@example.test and are removed afterwards.
 */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const photo = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: JPEG });
const MYKAD_NUMBER = '900101145555';

test.describe('host applications', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  const userIds: string[] = [];
  const emails: string[] = [];
  let hostId = '';

  test.beforeAll(() => {
    db = serviceClient();
  });

  test.afterAll(async () => {
    if (!db) return;
    if (hostId) {
      const { data: docs } = await db.from('host_documents').select('storage_path').eq('host_id', hostId);
      if (docs?.length) await db.storage.from('host-documents').remove(docs.map((d) => d.storage_path as string));
      await db.from('host_documents').delete().eq('host_id', hostId);
      await db.from('hosts').delete().eq('id', hostId);
    }
    if (emails.length) await db.from('email_outbox').delete().in('to_email', emails);
    for (const id of new Set(userIds)) await db.auth.admin.deleteUser(id);
  });

  test('applies with a Bangi postcode, is refused with another postcode, and is approved by the admin', async ({ browser }, testInfo) => {
    test.setTimeout(180_000);
    const tag = testInfo.project.name;
    const applicantEmail = testEmail(`applicant-${tag}`);
    const adminEmail = testEmail(`hostadmin-${tag}`);
    emails.push(applicantEmail);
    const { data: settings } = await db.from('app_settings').select('host_postcodes').eq('id', 1).single();
    const bangiPostcode = (settings?.host_postcodes as string[])[0];
    expect(bangiPostcode, 'the settings list at least one postcode').toBeTruthy();

    // --- Signed out: sent to sign in, then back to the application ---
    const visitor = await (await browser.newContext()).newPage();
    await visitor.goto('/host/apply');
    await expect(visitor).toHaveURL(/\/sign-in\?next=%2Fhost%2Fapply/);

    // --- Applicant: uploads both documents ---
    const applicantContext = await browser.newContext();
    const applicant = await applicantContext.newPage();
    userIds.push(await signIn(applicant, applicantEmail));
    await applicant.goto('/host/apply');
    await expect(applicant.getByRole('heading', { name: 'Jadi hos' })).toBeVisible();
    await expectNoHorizontalOverflow(applicant, 'host apply (ms)');
    await applicant.locator('#host-file-mykad').setInputFiles(photo('mykad.jpg'));
    await expect(applicant.getByTestId('doc-mykad')).toContainText('Dimuat naik');
    await applicant.locator('#host-file-address_proof').setInputFiles(photo('bill.jpg'));
    await expect(applicant.getByTestId('doc-address_proof')).toContainText('Dimuat naik');

    // --- Another postcode is refused ---
    const fill = async (postcode: string) => {
      await applicant.locator('#apply-legal_name').fill('Zainab Binti Ahmad');
      await applicant.locator('#apply-id_number').fill(MYKAD_NUMBER);
      await applicant.locator('#apply-display_name').fill('Zainab');
      await applicant.locator('#apply-phone').fill('012-345 6789');
      await applicant.locator('#apply-address').fill('12 Jalan Contoh, Bandar Baru Bangi');
      await applicant.locator('#apply-postcode').fill(postcode);
      await applicant.locator('#apply-bank_name').fill('Maybank');
      await applicant.locator('#apply-bank_account_name').fill('Zainab Binti Ahmad');
      await applicant.locator('#apply-bank_account_no').fill('1122334455');
      await applicant.locator('input[name="accept_terms"]').check();
      await applicant.getByRole('button', { name: 'Hantar permohonan' }).click();
    };
    await fill('99999');
    await expect(applicant.getByRole('alert').filter({ hasText: 'hanya penduduk Bangi boleh menjadi hos' })).toBeVisible();
    const { data: refused } = await db.from('hosts').select('id, terms_accepted_at').eq('user_id', userIds[0]).single();
    hostId = refused!.id as string;
    expect(refused!.terms_accepted_at, 'a refused application is not submitted').toBeNull();

    // --- A Bangi postcode is accepted; the application is waiting for the admin ---
    await fill(bangiPostcode);
    await expect(applicant.getByText('Permohonan dihantar')).toBeVisible();
    await expect(applicant.getByTestId('host-status')).toContainText('sedang disemak');
    const { data: sent } = await db.from('hosts').select('status, terms_accepted_at, terms_version, postcode').eq('id', hostId).single();
    expect(sent).toMatchObject({ status: 'applied', postcode: bangiPostcode });
    expect(sent!.terms_accepted_at).not.toBeNull();

    // The audit log and the admin's email say that it happened, never the identity or bank numbers.
    const { data: audits } = await db.from('audit_log').select('action, metadata').eq('entity_id', hostId);
    expect((audits ?? []).map((a) => a.action)).toContain('host.applied');
    expect(JSON.stringify(audits)).not.toContain(MYKAD_NUMBER);
    expect(JSON.stringify(audits)).not.toContain('1122334455');
    const { data: alert } = await db.from('email_outbox').select('template, data').like('dedupe_key', `host_applied:${hostId}:%`);
    expect(alert).toHaveLength(1);
    expect(alert![0].template).toBe('admin_host_applied');
    expect(JSON.stringify(alert![0].data)).not.toContain(MYKAD_NUMBER);

    // --- Admin: finds the application, opens a document, approves ---
    const adminContext = await browser.newContext();
    const admin = await adminContext.newPage();
    const adminId = await signIn(admin, adminEmail);
    userIds.push(adminId);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    await admin.goto('/admin/hosts');
    await expectNoHorizontalOverflow(admin, 'admin hosts (ms)');
    const row = admin.locator(`a[href="/admin/hosts/${hostId}"]`);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Zainab');
    await expect(row).toContainText(applicantEmail);

    await admin.goto(`/admin/hosts/${hostId}`);
    await expect(admin.locator('#application')).toContainText(MYKAD_NUMBER);
    const { data: docs } = await db.from('host_documents').select('id, kind').eq('host_id', hostId).eq('status', 'active');
    expect(docs).toHaveLength(2);
    const mykad = docs!.find((d) => d.kind === 'mykad')!;
    const adminView = await admin.request.get(`/api/host/documents/${mykad.id}`, { maxRedirects: 0 });
    expect(adminView.status()).toBe(302);
    // The applicant sees their own paper; a signed-out visitor sees nothing.
    expect((await applicant.request.get(`/api/host/documents/${mykad.id}`, { maxRedirects: 0 })).status()).toBe(302);
    expect((await visitor.request.get(`/api/host/documents/${mykad.id}`, { maxRedirects: 0 })).status()).toBe(404);

    await admin.getByRole('button', { name: 'Luluskan hos' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(admin.getByText('Hos diluluskan')).toBeVisible();
    const { data: approved } = await db.from('hosts').select('status, decided_by').eq('id', hostId).single();
    expect(approved).toMatchObject({ status: 'approved', decided_by: adminId });
    const { data: mail } = await db.from('email_outbox').select('template, to_email, locale').like('dedupe_key', `host_approved:${hostId}:%`);
    expect(mail).toEqual([{ template: 'host_approved', to_email: applicantEmail, locale: 'ms' }]);

    // --- Applicant: now a host with their own area and settings ---
    await applicant.goto('/host/apply');
    await expect(applicant).toHaveURL(/\/host$/);
    await expect(applicant.getByTestId('host-approved')).toBeVisible();
    await applicant.goto('/host/settings');
    await expectNoHorizontalOverflow(applicant, 'host settings (ms)');
    await expect(applicant.getByText('Zainab Binti Ahmad')).toBeVisible();
    await expect(applicant.getByText(MYKAD_NUMBER)).toHaveCount(0);
    await applicant.locator('#host-details-display_name').fill('Kak Zainab');
    await applicant.getByRole('button', { name: 'Simpan', exact: true }).click();
    await expect(applicant.getByText('Butiran disimpan')).toBeVisible();
    const { data: saved } = await db.from('hosts').select('display_name, legal_name').eq('id', hostId).single();
    expect(saved).toEqual({ display_name: 'Kak Zainab', legal_name: 'Zainab Binti Ahmad' });
  });
});
