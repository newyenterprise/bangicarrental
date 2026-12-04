import { expect, test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createCommunityCar, expectNoHorizontalOverflow, klLocal, RUN, serviceClient, signIn, testEmail } from './helpers';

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
  let listerHostId = '';
  let vehicleId = '';
  let modelId = '';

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
    if (vehicleId) {
      const { data: photos } = await db.from('vehicle_photos').select('storage_path').eq('vehicle_id', vehicleId);
      if (photos?.length) await db.storage.from('listing-photos').remove(photos.map((p) => p.storage_path as string));
      await db.from('email_outbox').delete().like('dedupe_key', `listing_%:${vehicleId}:%`);
      await db.from('audit_log').delete().eq('entity_id', vehicleId);
    }
    if (listerHostId) {
      const { data: papers } = await db.from('host_documents').select('storage_path').eq('host_id', listerHostId);
      if (papers?.length) await db.storage.from('host-documents').remove(papers.map((d) => d.storage_path as string));
      await db.from('host_documents').delete().eq('host_id', listerHostId);
    }
    if (vehicleId) await db.from('vehicles').delete().eq('id', vehicleId);
    if (listerHostId) await db.from('hosts').delete().eq('id', listerHostId);
    if (modelId) await db.from('vehicle_models').delete().eq('id', modelId);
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
    // The form that held the success message is gone once the page shows the new status, so the outcome is read
    // from the page itself.
    await expect(admin.getByTestId('host-decision')).toContainText('Diluluskan');
    await expect(admin.getByTestId('host-status')).toContainText('Diluluskan');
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

  test('an approved host adds a car, cannot price it above the limit, submits it, and the admin lists it', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const hostEmail = testEmail(`lister-${tag}`);
    const adminEmail = testEmail(`listadmin-${tag}`);
    emails.push(hostEmail);

    // --- Arrange: an approved host and a car type with price limits (RM80 to RM200 a day, deposit up to RM500) ---
    const { data: listerUser, error: userError } = await db.auth.admin.createUser({ email: hostEmail, email_confirm: true });
    expect(userError).toBeNull();
    userIds.push(listerUser!.user!.id);
    const { data: lister } = await db
      .from('hosts')
      .insert({ user_id: listerUser!.user!.id, is_business: false, legal_name: 'E2E Lister', display_name: 'Lister E2E', status: 'approved' })
      .select('id')
      .single();
    listerHostId = lister!.id as string;
    const { data: model } = await db
      .from('vehicle_models')
      .insert({
        slug: `e2e-${RUN}-${tag}`, name: `E2E Limited ${tag}`, seats: 5, status: 'preview', sort_order: 999,
        min_daily_rate_sen: 8000, max_daily_rate_sen: 20000, max_deposit_sen: 50000,
      })
      .select('id')
      .single();
    modelId = model!.id as string;

    // --- Host: a price above the limit is refused and nothing is saved ---
    const hostContext = await browser.newContext();
    const host = await hostContext.newPage();
    await signIn(host, hostEmail);
    await host.goto('/host');
    await expect(host.getByTestId('host-approved')).toBeVisible();
    await expect(host.getByTestId('host-car')).toHaveCount(0);
    await host.getByRole('link', { name: /Tambah kereta/ }).first().click();
    await expect(host.getByRole('heading', { name: 'Tambah kereta' })).toBeVisible();
    await expectNoHorizontalOverflow(host, 'host new car (ms)');
    const year = String(Number(klLocal(0).slice(0, 4)) - 2);
    const fillCar = async (rate: string, registration: string) => {
      await host.locator('#car-model_id').selectOption(modelId);
      await host.locator('#car-registration_no').fill(registration);
      await host.locator('#car-model_year').fill(year);
      await host.locator('#car-colour').fill('Putih');
      await host.locator('#car-daily_rate').fill(rate);
      await host.locator('#car-deposit').fill('300');
      await host.locator('#car-area').fill('Seksyen 9, Bandar Baru Bangi');
      await host.locator('#car-address').fill('99 Jalan Rahsia E2E, Bandar Baru Bangi');
      await host.locator('#car-road_tax_expiry').fill('2099-12-31');
      await host.locator('#car-insurance_expiry').fill('2099-12-31');
    };
    const registration = `E2E${RUN.toUpperCase()}${tag.toUpperCase()}`.slice(0, 20);
    await fillCar('300', registration);
    await host.getByRole('button', { name: 'Simpan dan teruskan' }).click();
    await expect(host.getByRole('alert').filter({ hasText: 'tidak boleh melebihi RM200' })).toBeVisible();
    const { count: afterRefusal } = await db.from('vehicles').select('id', { count: 'exact', head: true }).eq('host_id', listerHostId);
    expect(afterRefusal, 'a refused price saves no car').toBe(0);

    // --- Host: a price inside the limit creates a draft and opens the car's page ---
    await host.locator('#car-daily_rate').fill('150');
    await host.getByRole('button', { name: 'Simpan dan teruskan' }).click();
    await host.waitForURL(/\/host\/cars\/[0-9a-f-]{36}$/);
    vehicleId = host.url().split('/').pop()!;
    await expect(host.getByTestId('car-status')).toContainText('Draf');
    // The car type chosen before the refusal is still the one saved.
    const { data: draft } = await db.from('vehicles').select('listing_status, active, daily_rate_sen, host_id, registration_no, model_id').eq('id', vehicleId).single();
    expect(draft).toMatchObject({ listing_status: 'draft', active: false, daily_rate_sen: 15000, host_id: listerHostId, registration_no: registration, model_id: modelId });
    await expectNoHorizontalOverflow(host, 'host car (ms)');

    // The checklist names what is missing and the car cannot be sent yet.
    await expect(host.getByTestId('checklist')).toContainText('sekurang-kurangnya 3 gambar');
    await expect(host.getByRole('button', { name: 'Hantar untuk semakan' })).toBeDisabled();

    // --- Host: photos and papers ---
    await host.locator('#car-photo-file').setInputFiles([photo('1.jpg'), photo('2.jpg'), photo('3.jpg')]);
    await expect(host.getByTestId('car-photo')).toHaveCount(3);
    for (const kind of ['grant', 'road_tax', 'insurance']) {
      await host.locator(`#host-file-${kind}`).setInputFiles(photo(`${kind}.jpg`));
      await expect(host.getByTestId(`doc-${kind}`)).toContainText('Dimuat naik');
    }
    // A photo's address is the car's id and a random name: nothing about the host.
    const { data: photos } = await db.from('vehicle_photos').select('storage_path').eq('vehicle_id', vehicleId);
    expect(photos).toHaveLength(3);
    for (const row of photos!) {
      expect(row.storage_path).toMatch(new RegExp(`^${vehicleId}/[0-9a-f-]{36}\\.jpg$`));
      expect(row.storage_path).not.toContain(listerHostId);
    }
    await expect(host.getByTestId('checklist-ready')).toBeVisible();

    // --- Host: sends it for review; the admin is told once ---
    await host.getByRole('button', { name: 'Hantar untuk semakan' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The send form is gone once the car is waiting for review, so the outcome is read from the page.
    await expect(host.getByTestId('car-review-note')).toContainText('Sedang disemak');
    await expect(host.getByTestId('car-status')).toContainText('Menunggu semakan');
    const { data: submitted } = await db.from('vehicles').select('listing_status, active').eq('id', vehicleId).single();
    expect(submitted).toMatchObject({ listing_status: 'pending_review', active: false });
    const { data: alert } = await db.from('email_outbox').select('template, to_email').like('dedupe_key', `listing_submitted:${vehicleId}:%`);
    expect(alert).toEqual([{ template: 'admin_listing_submitted', to_email: 'admin' }]);
    // Not visible to visitors yet.
    const { data: hiddenFromPublic } = await db.from('public_vehicles').select('id').eq('id', vehicleId);
    expect(hiddenFromPublic).toHaveLength(0);

    // --- Admin: finds it waiting, sees the host and the papers, and lists it ---
    const adminContext = await browser.newContext();
    const admin = await adminContext.newPage();
    const adminId = await signIn(admin, adminEmail);
    userIds.push(adminId);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    await admin.goto('/admin/listings');
    await expectNoHorizontalOverflow(admin, 'admin listings (ms)');
    const row = admin.locator(`a[href="/admin/listings/${vehicleId}"]`);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Lister E2E');
    await admin.goto(`/admin/listings/${vehicleId}`);
    await expectNoHorizontalOverflow(admin, 'admin listing (ms)');
    await expect(admin.getByTestId('listing-status')).toContainText('Menunggu semakan');
    await expect(admin.locator(`a[href="/admin/hosts/${listerHostId}"]`)).toHaveText('Lister E2E');
    const { data: papers } = await db.from('host_documents').select('id, kind').eq('vehicle_id', vehicleId).eq('status', 'active');
    expect(papers).toHaveLength(3);
    const grant = papers!.find((p) => p.kind === 'grant')!;
    await expect(admin.locator(`a[href="/api/host/documents/${grant.id}"]`)).toHaveCount(1);
    expect((await admin.request.get(`/api/host/documents/${grant.id}`, { maxRedirects: 0 })).status()).toBe(302);

    await admin.getByRole('button', { name: 'Senaraikan kereta' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(admin.getByTestId('listing-decision')).toContainText('Disenaraikan');
    const { data: listed } = await db.from('vehicles').select('listing_status, active, review_note').eq('id', vehicleId).single();
    expect(listed).toMatchObject({ listing_status: 'listed', active: true, review_note: null });
    const { data: onSite } = await db.from('public_vehicles').select('id, host_first_name').eq('id', vehicleId);
    expect(onSite).toEqual([{ id: vehicleId, host_first_name: 'Lister' }]);
    const { data: approvedMail } = await db.from('email_outbox').select('template, to_email, locale').like('dedupe_key', `listing_approved:${vehicleId}:%`);
    expect(approvedMail).toEqual([{ template: 'listing_approved', to_email: hostEmail, locale: 'ms' }]);
    const { data: audits } = await db.from('audit_log').select('action, metadata').eq('entity_id', vehicleId);
    expect((audits ?? []).map((a) => a.action)).toEqual(expect.arrayContaining(['vehicle.created', 'vehicle.submitted', 'listing.listed']));
    expect(JSON.stringify(audits)).not.toContain('Jalan Rahsia');

    // --- Admin: may save a price outside the limits (with a warning) and the car stays listed ---
    await admin.locator('#car-daily_rate').fill('300');
    await admin.getByRole('button', { name: 'Simpan', exact: true }).click();
    await expect(admin.getByText('Disimpan, tetapi perhatian')).toBeVisible();
    const { data: adminSaved } = await db.from('vehicles').select('listing_status, daily_rate_sen').eq('id', vehicleId).single();
    expect(adminSaved).toMatchObject({ listing_status: 'listed', daily_rate_sen: 30000 });

    // --- Host: changing the registration number sends the listed car back to review ---
    await host.goto(`/host/cars/${vehicleId}`);
    await expect(host.getByTestId('car-status')).toContainText('Disenaraikan');
    await host.locator('#car-registration_no').fill(`${registration.slice(0, 15)}X`);
    await host.locator('#car-daily_rate').fill('150');
    await host.getByRole('button', { name: 'Simpan', exact: true }).click();
    await expect(host.getByText('perlu disemak semula')).toBeVisible();
    const { data: back } = await db.from('vehicles').select('listing_status, active').eq('id', vehicleId).single();
    expect(back).toMatchObject({ listing_status: 'pending_review', active: false });
    const { data: gone } = await db.from('public_vehicles').select('id').eq('id', vehicleId);
    expect(gone).toHaveLength(0);

    // --- Admin: the variant and internal label are the admin's, and the host never sees them ---
    await admin.goto(`/admin/listings/${vehicleId}`);
    await admin.locator('#car-label').fill('E2E Satu');
    await admin.locator('#car-notes').fill('Highway Star Hybrid');
    await admin.getByRole('button', { name: 'Simpan', exact: true }).click();
    // Anchored: the form's own hint says "…harga di luar had jenis kereta disimpan dengan amaran", which a plain
    // text match for "Kereta disimpan" finds before the save has finished.
    await expect(admin.getByRole('status').filter({ hasText: /^(Kereta disimpan\.|Disimpan, tetapi perhatian)/ })).toBeVisible();
    const { data: variant } = await db.from('vehicles').select('label, notes').eq('id', vehicleId).single();
    expect(variant).toEqual({ label: 'E2E Satu', notes: 'Highway Star Hybrid' });
    await host.goto(`/host/cars/${vehicleId}`);
    await expect(host.locator('#car-label')).toHaveCount(0);
    await expect(host.locator('#car-notes')).toHaveCount(0);

    // --- A paused car is not a way round review: a new paper, or a new registration number, sends it back too ---
    const listAgain = async () => {
      await admin.goto(`/admin/listings/${vehicleId}`);
      await admin.getByRole('button', { name: 'Senaraikan kereta' }).click();
      await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
      await expect(admin.getByTestId('listing-decision')).toContainText('Disenaraikan');
    };
    const pause = async () => {
      await host.goto(`/host/cars/${vehicleId}`);
      await host.getByRole('button', { name: 'Jeda kereta' }).click();
      await expect(host.getByTestId('car-status')).toContainText('Dijeda');
    };
    await listAgain();
    await pause();
    await host.locator('#host-file-grant').setInputFiles(photo('grant-2.jpg'));
    await expect(host.getByTestId('doc-grant')).toContainText('Dimuat naik');
    await expect(host.getByTestId('car-status')).toContainText('Menunggu semakan');
    const { data: paperBack } = await db.from('vehicles').select('listing_status, active').eq('id', vehicleId).single();
    expect(paperBack).toMatchObject({ listing_status: 'pending_review', active: false });

    await listAgain();
    await pause();
    await host.locator('#car-registration_no').fill(`${registration.slice(0, 15)}Y`);
    await host.getByRole('button', { name: 'Simpan', exact: true }).click();
    await expect(host.getByText('perlu disemak semula')).toBeVisible();
    const { data: identityBack } = await db.from('vehicles').select('listing_status, active').eq('id', vehicleId).single();
    expect(identityBack).toMatchObject({ listing_status: 'pending_review', active: false });
  });
});

/**
 * A host hands their own car over: the booking is paid, its driver approved and the agreement signed (set up
 * directly), then the host records the readings, cannot confirm with three photos, and confirms with four.
 * The host sees the driver's name and the last four licence characters, never the renter's papers.
 */
test.describe('host handover', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  let car: Awaited<ReturnType<typeof createCommunityCar>> | null = null;
  let bookingId = '';
  const ID_NUMBER = '900101145555';
  const LICENCE = 'D98765432';

  test.beforeAll(() => {
    db = serviceClient();
  });

  test.afterAll(async () => {
    if (!db) return;
    if (bookingId) {
      const { data: photos } = await db.from('handover_photos').select('storage_path').eq('booking_id', bookingId);
      if (photos?.length) await db.storage.from('handover-photos').remove(photos.map((p) => p.storage_path as string));
      await db.from('email_outbox').delete().eq('booking_id', bookingId);
      await db.from('audit_log').delete().eq('booking_id', bookingId);
      await db.from('handover_notes').delete().eq('booking_id', bookingId);
      await db.from('bookings').delete().eq('id', bookingId);
    }
    if (car) await car.remove();
  });

  test('a host cannot confirm a pickup with 3 photos, confirms it with 4, and sees the driver\'s name and last four licence characters but no document links', async ({ browser }, testInfo) => {
    test.setTimeout(180_000);
    const tag = `handover${testInfo.project.name}`;
    car = await createCommunityCar(tag);
    const { data: vehicle } = await db.from('vehicles').select('model_id, host_id').eq('id', car.id).single();
    const { data: hostRow } = await db.from('hosts').select('user_id').eq('id', vehicle!.host_id).single();

    // --- Arrange: a paid booking on the host's car, ready for pickup ---
    const renterEmail = testEmail(`handover-renter-${testInfo.project.name}`);
    const { data: booking, error: bookingError } = await db
      .from('bookings')
      .insert({
        reference: `BCR-H${RUN}${testInfo.project.name}`.slice(0, 20).toUpperCase(),
        customer_name: 'Aina Binti Ali',
        customer_email: renterEmail,
        customer_phone: '012-345 6789',
        model_id: vehicle!.model_id,
        vehicle_id: car.id,
        starts_at: new Date(Date.now() - 3600_000).toISOString(),
        ends_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        status: 'confirmed',
        payment_status: 'paid',
        days: 2,
        daily_rate_sen: 20000,
        rental_total_sen: 40000,
        deposit_sen: 30000,
      })
      .select('id, reference')
      .single();
    expect(bookingError).toBeNull();
    bookingId = booking!.id as string;
    const { data: dates } = await db.from('bookings').select('starts_at, ends_at').eq('id', bookingId).single();
    const { error: occupancyError } = await db
      .from('occupancy')
      .insert({ vehicle_id: car.id, period: `[${dates!.starts_at},${dates!.ends_at})`, kind: 'booking', booking_id: bookingId });
    expect(occupancyError).toBeNull();
    const { data: driver } = await db
      .from('drivers')
      .insert({ full_name: 'Aina Binti Ali', id_number: ID_NUMBER, licence_number: LICENCE, licence_expiry: '2099-12-31', phone: '0123456789', status: 'approved' })
      .select('id')
      .single();
    await db.from('booking_drivers').insert({ booking_id: bookingId, driver_id: driver!.id, is_primary: true });
    const { data: template } = await db.from('agreement_templates').select('id').eq('locale', 'ms').limit(1).single();
    await db.from('agreements').insert({
      booking_id: bookingId, version: 1, template_id: template!.id, locale: 'ms', title: 'E2E', rendered_body: 'E2E', details_hash: 'e2e', status: 'signed', signed_at: new Date().toISOString(),
    });

    // --- Host: finds the booking and sees only what a host may see ---
    const host = await (await browser.newContext()).newPage();
    await signIn(host, testEmail(`host-${tag}`));
    await host.goto('/host/bookings');
    await expectNoHorizontalOverflow(host, 'host bookings (ms)');
    await host.locator(`a[href="/host/bookings/${bookingId}"]`).click();
    await expect(host.getByTestId('host-booking-reference')).toHaveText(booking!.reference as string);
    await expectNoHorizontalOverflow(host, 'host booking (ms)');
    const driverRow = host.getByTestId('host-driver');
    await expect(driverRow).toContainText('Aina Binti Ali');
    await expect(driverRow).toContainText('5432');
    await expect(driverRow).toContainText('Disahkan');
    const page = await host.content();
    for (const secret of [ID_NUMBER, LICENCE, renterEmail]) expect(page, 'nothing private on the host page').not.toContain(secret);
    await expect(host.locator('a[href^="/api/documents/"]')).toHaveCount(0);
    await expect(host.getByRole('link', { name: '012-345 6789' })).toBeVisible();

    // --- Host: readings first; they do not hand the car over by themselves ---
    const pickup = host.locator('#handover-pickup');
    await pickup.getByLabel('Odometer (km)').fill('32100');
    await pickup.getByRole('button', { name: 'Simpan bacaan ambil' }).click();
    await expect(host.getByTestId('handover-pickup-status')).toContainText('Belum disahkan');
    expect((await db.from('bookings').select('rental_status').eq('id', bookingId).single()).data?.rental_status).toBe('not_started');

    // --- Three photos are not enough ---
    await pickup.locator('input[type="file"]').setInputFiles([photo('1.jpg'), photo('2.jpg'), photo('3.jpg')]);
    await expect(host.getByTestId('handover-pickup-photo')).toHaveCount(3);
    await pickup.getByRole('button', { name: 'Sahkan ambil kereta' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host.getByRole('alert').filter({ hasText: 'sekurang-kurangnya 4 gambar' })).toBeVisible();
    expect((await db.from('bookings').select('rental_status').eq('id', bookingId).single()).data?.rental_status).toBe('not_started');

    // --- The fourth photo lets the pickup be confirmed ---
    await pickup.locator('input[type="file"]').setInputFiles(photo('4.jpg'));
    await expect(host.getByTestId('handover-pickup-photo')).toHaveCount(4);
    await pickup.getByRole('button', { name: 'Sahkan ambil kereta' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect.poll(async () => (await db.from('bookings').select('rental_status').eq('id', bookingId).single()).data?.rental_status).toBe('picked_up');
    const { data: record } = await db.from('handovers').select('mileage_km, recorded_by, completed_at').eq('booking_id', bookingId).eq('kind', 'pickup').single();
    expect(record).toMatchObject({ mileage_km: 32100, recorded_by: hostRow!.user_id });
    expect(record!.completed_at).not.toBeNull();
    await host.reload();
    await expect(host.getByTestId('handover-pickup-status')).toContainText('Disahkan');

    // --- The photos are private: the host opens one, a stranger cannot ---
    const { data: photos } = await db.from('handover_photos').select('id').eq('booking_id', bookingId);
    expect(photos).toHaveLength(4);
    expect((await host.request.get(`/api/handover-photos/${photos![0].id}`, { maxRedirects: 0 })).status()).toBe(302);
    const stranger = await (await browser.newContext()).newPage();
    const strangerId = await signIn(stranger, testEmail(`handover-stranger-${testInfo.project.name}`));
    expect((await stranger.request.get(`/api/handover-photos/${photos![0].id}`, { maxRedirects: 0 })).status()).toBe(404);
    await stranger.context().close();
    await db.auth.admin.deleteUser(strangerId);

    // --- The host's calendar shows the booking by reference only ---
    await host.goto(`/host/calendar?month=${klLocal(0).slice(0, 7)}`);
    await expectNoHorizontalOverflow(host, 'host calendar (ms)');
    await expect(host.locator(`a[href="/host/bookings/${bookingId}"]`)).toHaveText(booking!.reference as string);
    await expect(host.getByText('Aina Binti Ali')).toHaveCount(0);
  });
});
