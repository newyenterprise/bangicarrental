import { createHash } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { businessSerenaId, expectNoHorizontalOverflow, serviceClient, setLanguage, signIn, testEmail } from './helpers';

/**
 * The whole post-payment journey, through the real pages:
 * renter submits a licence -> admin requests a correction -> renter resubmits
 * -> admin approves -> renter signs -> both download the same signed PDF ->
 * admin records the pickup and the return (readings, four photos, confirm; the
 * deposit was already collected by the online payment). Then the same renter books again: the approved driver
 * is reused, and editing that driver withdraws the approval from every
 * upcoming booking at once.
 *
 * The rental payment itself is simulated by calling the same database function
 * the Stripe webhook calls. All records use *@example.test and are removed afterwards.
 */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const photo = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: JPEG });
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test.describe('renter and admin journey', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  let bookingId = '';
  let driverId = '';
  let renterId = '';
  let month = 0;
  let renter: Page;
  let admin: Page;
  const bookingIds: string[] = [];
  let reference = '';
  let renterEmail = '';
  let adminEmail = '';
  let strangerEmail = '';
  const userIds: string[] = [];
  let publishedForTest: string[] = [];

  async function newPage(browser: Browser, email: string): Promise<Page> {
    const context = await browser.newContext();
    const page = await context.newPage();
    userIds.push(await signIn(page, email));
    return page;
  }

  test.beforeAll(async ({}, testInfo) => {
    db = serviceClient();
    const tag = testInfo.project.name;
    renterEmail = testEmail(`renter-${tag}`);
    adminEmail = testEmail(`admin-${tag}`);
    strangerEmail = testEmail(`stranger-${tag}`);

    // Signing needs a published agreement. If the operator has not published one yet,
    // publish the drafts for the duration of this test only and put them back afterwards.
    const { data: templates } = await db.from('agreement_templates').select('id, locale, version, status');
    if (!templates?.some((t) => t.status === 'published')) {
      // One published template per language is allowed: the newest draft of each (it names the host).
      const drafts = (templates ?? []).filter((t) => t.status === 'draft').sort((a, b) => b.version - a.version);
      publishedForTest = ['ms', 'en'].flatMap((locale) => drafts.filter((t) => t.locale === locale).slice(0, 1).map((t) => t.id));
      await db.from('agreement_templates').update({ status: 'published' }).in('id', publishedForTest);
    }

    month = tag === 'phone' ? 3 : 5; // keep the two projects on different dates
    // A guest booking, paid before the renter has an account: claiming it gives the driver to the account.
    ({ id: bookingId, reference } = await paidBooking(1, null));
  });

  /** A booking of the business Serena on days `day`..`day + 2` of the test month, paid through the database function the webhook calls. */
  async function paidBooking(day: number, renter: string | null): Promise<{ id: string; reference: string }> {
    const vehicleId = await businessSerenaId();
    const start = new Date(Date.UTC(2033, month, day, 2)).toISOString();
    const end = new Date(Date.UTC(2033, month, day + 2, 2)).toISOString();
    const { data: hold, error } = await db.rpc('create_vehicle_hold', {
      p_vehicle_id: vehicleId, p_starts_at: start, p_ends_at: end,
      p_name: 'Aina Binti Ali', p_email: renterEmail, p_phone: '012-345 6789', p_locale: 'ms', p_renter_id: renter,
    });
    if (error) throw new Error(`Could not create the test booking: ${error.message}`);
    bookingIds.push(hold.booking_id);
    const paid = await db.rpc('record_payment_success', {
      p_booking_id: hold.booking_id, p_checkout_session_id: `cs_test_e2e_${hold.booking_id}`, p_payment_intent_id: `pi_e2e_${hold.booking_id}`, p_amount_sen: hold.quote.total_sen,
    });
    expect(paid.data).toBe('paid');
    return { id: hold.booking_id, reference: hold.reference };
  }

  /** Reads the agreement, ticks the box, draws a signature and signs. */
  async function signAgreement(page: Page, url: string): Promise<void> {
    await page.goto(`${url}/agreement`);
    await page.locator('input[name="accept"]').check();
    const pad = page.getByTestId('signature-pad');
    await pad.scrollIntoViewIfNeeded();
    const rect = (await pad.boundingBox())!;
    await page.mouse.move(rect.x + 20, rect.y + rect.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 12; i += 1) await page.mouse.move(rect.x + 20 + i * 12, rect.y + rect.height / 2 + (i % 2 ? -18 : 18), { steps: 3 });
    await page.mouse.up();
    await page.getByRole('button', { name: 'Tandatangan perjanjian' }).click();
    await expect(page.getByTestId('agreement-signed')).toBeVisible({ timeout: 45_000 });
  }

  test.afterAll(async () => {
    if (!db) return;
    const walk = async (bucket: string, prefix: string) => {
      const { data } = await db.storage.from(bucket).list(prefix, { limit: 100 });
      for (const entry of data ?? []) {
        if (entry.id === null) await walk(bucket, `${prefix}/${entry.name}`);
        else await db.storage.from(bucket).remove([`${prefix}/${entry.name}`]);
      }
    };
    for (const id of bookingIds) {
      for (const bucket of ['agreements', 'handover-photos']) await walk(bucket, id);
    }
    // Identity documents are stored under the account that owns the driver.
    for (const id of new Set(userIds)) await walk('renter-documents', id);
    // A booking keeps its handover notes, so they go first.
    if (bookingIds.length) await db.from('handover_notes').delete().in('booking_id', bookingIds);
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    if (publishedForTest.length) await db.from('agreement_templates').update({ status: 'draft', published_at: null, published_by: null }).in('id', publishedForTest);
    for (const id of new Set(userIds)) await db.auth.admin.deleteUser(id);
  });

  test('licence, correction, approval, signature, shared PDF, pickup and return', async ({ browser }) => {
    // Seven minutes: on a dev server that starts cold (pnpm test:local) this first journey also pays for the first compile of
    // every page it opens, and it took over four minutes when the machine was busy.
    test.setTimeout(420_000);
    const bookingUrl = `/bookings/${bookingId}`;

    // --- Renter: sees the booking, completes details, uploads documents, submits ---
    renter = await newPage(browser, renterEmail);
    renterId = userIds[userIds.length - 1];
    await renter.goto('/bookings');
    await expect(renter.getByText(reference)).toBeVisible();
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('reference')).toHaveText(reference);
    await expect(renter.getByTestId('next-details')).toBeVisible();
    // The renter's booking shows every line of what was paid: rental, service fee, deposit and the total.
    await expect(renter.getByTestId('rental-amount')).toHaveText('RM700');
    await expect(renter.getByTestId('service-fee-amount')).toHaveText('RM35');
    await expect(renter.getByTestId('deposit-amount')).toHaveText('RM500');
    await expect(renter.getByTestId('total-amount')).toHaveText('RM1,235');
    await expect(renter.getByText('Perlu dibayar semasa ambil kereta')).toHaveCount(0);
    // While the renter still owes driver details, the page shows the deadline and what happens if it is missed.
    const deadlineNote = renter.getByTestId('verification-deadline');
    await expect(deadlineNote).toContainText('Lengkapkan sebelum');
    await expect(deadlineNote).toContainText('dibatalkan secara automatik');
    await expectNoHorizontalOverflow(renter, 'renter booking (ms)');
    await setLanguage(renter, 'en');
    await expect(deadlineNote).toContainText('Complete by');
    await expect(deadlineNote).toContainText('cancelled automatically');
    await expectNoHorizontalOverflow(renter, 'renter booking deadline (en)');
    await setLanguage(renter, 'ms');

    // The booking's main driver now belongs to the renter's account and is the renter themselves.
    const { data: link } = await db.from('booking_drivers').select('driver_id').eq('booking_id', bookingId).eq('is_primary', true).single();
    driverId = link!.driver_id;
    const driver = { id: driverId };
    await expect.poll(async () => (await db.from('drivers').select('owner_id, is_self').eq('id', driverId).single()).data).toEqual({ owner_id: renterId, is_self: true });
    const driverUrl = `/account/drivers/${driverId}?booking=${bookingId}`;
    // Old links to the booking's driver page open the driver on the account.
    await renter.goto(`${bookingUrl}/drivers/${driverId}`);
    await expect(renter).toHaveURL(new RegExp(`/account/drivers/${driverId}\\?booking=${bookingId}`));
    await renter.locator('#id_number').fill('900101-10-1234');
    await renter.locator('#date_of_birth').fill('1990-01-01');
    await renter.locator('#address').fill('1 Jalan Contoh, 43650 Bandar Baru Bangi');
    await renter.locator('#licence_number').fill('L1234567');
    await renter.locator('#licence_expiry').fill('2035-01-01');
    await renter.locator('#nationality').selectOption('MY');
    await renter.locator('#licence_country').selectOption('MY');
    await renter.getByRole('button', { name: 'Simpan butiran' }).click();
    await expect(renter.getByText('Butiran disimpan.')).toBeVisible();

    for (const kind of ['identity', 'licence'] as const) {
      const box = renter.getByTestId(`doc-${kind}`);
      await box.locator('input[type="file"]').setInputFiles(photo(`${kind}.jpg`));
      await expect(box.getByText('Dimuat naik').first()).toBeVisible({ timeout: 30_000 });
    }
    await expectNoHorizontalOverflow(renter, 'driver page (ms)');
    await renter.reload();
    await renter.getByRole('button', { name: 'Hantar untuk semakan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driver!.id).single()).data?.status).toBe('submitted');
    // Submitting from a booking goes back to that booking.
    await expect(renter).toHaveURL(new RegExp(`${bookingUrl}$`));
    await expect(renter.getByTestId('next-review')).toBeVisible();
    // Waiting for the admin's review: the renter owes nothing, so no deadline is shown.
    await expect(renter.getByTestId('verification-deadline')).toHaveCount(0);

    // --- Admin: finds the driver once in the review queue, asks for a correction the renter can see ---
    admin = await newPage(browser, adminEmail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', userIds[userIds.length - 1]);
    const adminUrl = `/admin/bookings/${bookingId}`;
    const reviewUrl = `/admin/review/${driverId}`;
    await admin.goto('/admin');
    await expect(admin).toHaveURL(/\/admin$/);
    await expectNoHorizontalOverflow(admin, 'admin today (ms)');
    await admin.goto('/admin/review');
    await expect(admin.locator(`a[href="${reviewUrl}"]`)).toHaveCount(1);
    await expect(admin.locator(`a[href="${reviewUrl}"]`)).toContainText(renterEmail);
    await expect(admin.locator(`a[href="${reviewUrl}"]`)).toContainText(reference);
    // The booking page shows the driver's status and links to the review; it has no decision form of its own.
    await admin.goto(adminUrl);
    await expect(admin.locator('#verification').locator(`a[href="${reviewUrl}"]`)).toContainText('Aina Binti Ali');
    await expect(admin.locator('#verification').getByRole('button', { name: 'Luluskan pemandu' })).toHaveCount(0);
    await admin.goto(reviewUrl);
    const verification = admin.locator('#verification');
    await expect(verification.getByText(renterEmail)).toBeVisible();
    await verification.getByText('Minta pembetulan').click();
    await verification.getByLabel(/Apa yang perlu dibetulkan/).fill('Gambar lesen kabur. Sila ambil semula.');
    await verification.getByRole('button', { name: 'Hantar permintaan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driver!.id).single()).data?.status).toBe('correction_requested');
    await expect(verification.getByTestId('driver-decision')).toContainText('Pembetulan diminta');

    // --- Renter: sees exactly what to fix, replaces the licence, resubmits ---
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('next-correct')).toBeVisible();
    await renter.goto(driverUrl);
    await expect(renter.getByTestId('correction-reason')).toContainText('Gambar lesen kabur. Sila ambil semula.');
    const licence = renter.getByTestId('doc-licence');
    await licence.locator('input[type="file"]').setInputFiles(photo('licence-retake.jpg'));
    await expect.poll(async () => (await db.from('documents').select('id', { count: 'exact', head: true }).eq('driver_id', driver!.id).eq('kind', 'licence').eq('status', 'superseded')).count).toBe(1);
    await renter.reload();
    await renter.getByRole('button', { name: 'Hantar untuk semakan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driver!.id).single()).data?.status).toBe('submitted');

    // --- Admin: opens a document privately, then approves ---
    await admin.goto(reviewUrl);
    const { data: docs } = await db.from('documents').select('id').eq('driver_id', driver!.id).eq('status', 'active');
    const adminDoc = await admin.request.get(`/api/documents/${docs![0].id}`);
    expect(adminDoc.status()).toBe(200);
    await verification.getByRole('button', { name: 'Luluskan pemandu' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driver!.id).single()).data?.status).toBe('approved');
    await expect(verification.getByTestId('driver-decision')).toContainText('Diluluskan');
    await expect.poll(async () => (await db.from('agreements').select('status').eq('booking_id', bookingId).maybeSingle()).data?.status).toBe('pending_signature');

    // Recording pickup is refused until the agreement is signed.
    await admin.goto(adminUrl);
    await expect(admin.locator('#handover').getByRole('button', { name: 'Simpan bacaan ambil' })).toHaveCount(0);

    // --- Renter: reads the full agreement, accepts and signs ---
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('next-sign')).toBeVisible();
    await renter.goto(`${bookingUrl}/agreement`);
    const body = renter.getByTestId('agreement-body');
    await expect(body).toContainText(reference);
    await expect(body).toContainText('Aina Binti Ali');
    await expect(body).toContainText('RM700');
    await expect(body).toContainText('RM500');
    await expectNoHorizontalOverflow(renter, 'agreement (ms)');
    await setLanguage(renter, 'en');
    await expectNoHorizontalOverflow(renter, 'agreement (en)');
    await setLanguage(renter, 'ms');

    await signAgreement(renter, bookingUrl);

    const { data: agreement } = await db.from('agreements').select('id, status, signer_email, signed_at, pdf_path').eq('booking_id', bookingId).single();
    expect(agreement).toMatchObject({ status: 'signed', signer_email: renterEmail });
    expect(agreement!.signed_at).toBeTruthy();

    // --- The renter and the admin download the very same signed PDF ---
    const pdfUrl = `/api/agreements/${agreement!.id}/pdf`;
    const renterPdf = await renter.request.get(pdfUrl);
    const adminPdf = await admin.request.get(pdfUrl);
    expect(renterPdf.status()).toBe(200);
    expect(adminPdf.status()).toBe(200);
    const renterBytes = await renterPdf.body();
    expect(renterBytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(sha(await adminPdf.body())).toBe(sha(renterBytes));

    // --- An unrelated renter cannot see any of it ---
    const stranger = await newPage(browser, strangerEmail);
    expect((await stranger.goto(bookingUrl))?.status()).toBe(404);
    expect((await stranger.request.get(pdfUrl)).status()).toBe(404);
    expect((await stranger.request.get(`/api/documents/${docs![0].id}`)).status()).toBe(404);
    await stranger.goto('/bookings');
    await expect(stranger.getByText(reference)).toHaveCount(0);
    await stranger.goto('/admin');
    await expect(stranger).not.toHaveURL(/\/admin/);
    await stranger.context().close();

    // --- Renter: now ready, and the private pickup details appear ---
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('next-ready')).toBeVisible();

    // --- Admin: the deposit was collected by the payment; pickup and return ---
    await admin.goto(adminUrl);
    await expect(admin.locator('#status').getByText('Sedia untuk diambil')).toBeVisible();
    const deposit = admin.locator('#deposit');
    expect((await db.from('bookings').select('deposit_status').eq('id', bookingId).single()).data?.deposit_status).toBe('collected');
    // Nothing to collect or hand back in person: a deposit paid online goes back by refund, so only a deduction is recorded.
    await deposit.locator('summary').click();
    await expect(deposit.getByLabel('Jenis').locator('option[value="collected"]')).toHaveCount(0);
    await expect(deposit.getByLabel('Jenis').locator('option[value="returned"]')).toHaveCount(0);
    await expect(deposit.getByLabel('Jenis').locator('option[value="deduction"]')).toHaveCount(1);
    await expect(admin.getByText('Kutip deposit')).toHaveCount(0);

    // Each handover is two steps: save the readings, add at least four photos, then confirm.
    const rentalStatus = async () => (await db.from('bookings').select('rental_status').eq('id', bookingId).single()).data?.rental_status;
    const handOver = async (kind: 'pickup' | 'return', mileage: string, save: string, confirm: string) => {
      await admin.goto(adminUrl);
      const section = admin.locator(`#handover-${kind}`);
      await section.getByLabel('Odometer (km)').fill(mileage);
      await section.getByRole('button', { name: save }).click();
      await expect(admin.getByTestId(`handover-${kind}-status`)).toContainText('Belum disahkan');
      await section.locator('input[type="file"]').setInputFiles([1, 2, 3, 4].map((n) => photo(`${kind}-${n}.jpg`)));
      await expect(admin.getByTestId(`handover-${kind}-photo`)).toHaveCount(4);
      await section.getByRole('button', { name: confirm }).click();
      await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    };
    await handOver('pickup', '45210', 'Simpan bacaan ambil', 'Sahkan ambil kereta');
    await expect.poll(rentalStatus).toBe('picked_up');

    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('next-active')).toBeVisible();
    // The renter sees the condition photos of their own booking.
    await expect(renter.getByTestId('renter-pickup-photo')).toHaveCount(4);
    const { data: pickupPhotos } = await db.from('handover_photos').select('id').eq('booking_id', bookingId);
    expect((await renter.request.get(`/api/handover-photos/${pickupPhotos![0].id}`, { maxRedirects: 0 })).status()).toBe(302);

    await handOver('return', '45630', 'Simpan bacaan pulang', 'Sahkan pemulangan');
    await expect.poll(rentalStatus).toBe('returned');

    // The online deposit stays held until its release time, 48 hours after the return. The rental status moves
    // a moment before the release time is written, in the same confirmation.
    const releaseRow = async () => (await db.from('bookings').select('deposit_release_at, deposit_hold').eq('id', bookingId).single()).data;
    await expect.poll(async () => (await releaseRow())?.deposit_release_at ?? null).not.toBeNull();
    const release = await releaseRow();
    expect(release!.deposit_hold).toBe(false);
    const hoursAway = (Date.parse(release!.deposit_release_at as string) - Date.now()) / 3600_000;
    expect(hoursAway).toBeGreaterThan(47);
    expect(hoursAway).toBeLessThanOrEqual(48);
    await admin.goto(adminUrl);
    await expect(admin.getByTestId('deposit-release')).toContainText('Dijadualkan');
    await expect(admin.locator('#payment')).toContainText('RM1,235');
    await expectNoHorizontalOverflow(admin, 'admin booking (ms)');
    await setLanguage(admin, 'en');
    await expectNoHorizontalOverflow(admin, 'admin booking (en)');

    // --- The books: the payment is the total, the deposit is held, and every step names who did it ---
    const { data: final } = await db.from('bookings').select('payment_status, rental_status, deposit_status, rental_total_sen, service_fee_sen, total_sen, refunded_sen').eq('id', bookingId).single();
    expect(final).toEqual({ payment_status: 'paid', rental_status: 'returned', deposit_status: 'collected', rental_total_sen: 70000, service_fee_sen: 3500, total_sen: 123500, refunded_sen: 0 });
    const { data: payments } = await db.from('payments').select('amount_sen, status').eq('booking_id', bookingId);
    expect(payments).toEqual([{ amount_sen: 123500, status: 'succeeded' }]);
    // The payment collected the deposit: one ledger row, taken online, recorded by nobody.
    const { data: ledger } = await db.from('deposit_transactions').select('kind, amount_sen, method').eq('booking_id', bookingId).order('created_at');
    expect(ledger).toEqual([{ kind: 'collected', amount_sen: 50000, method: 'online' }]);
    const { data: handovers } = await db.from('handovers').select('kind, mileage_km, recorded_by, completed_at').eq('booking_id', bookingId).order('recorded_at');
    expect(handovers!.map((h) => [h.kind, h.mileage_km])).toEqual([['pickup', 45210], ['return', 45630]]);
    for (const h of handovers!) expect(h.completed_at, `${h.kind} confirmed`).not.toBeNull();
    const adminId = userIds[1];
    for (const row of handovers!) expect(row.recorded_by).toBe(adminId);
    const { data: auditRows } = await db.from('audit_log').select('action').eq('booking_id', bookingId);
    const actions = new Set(auditRows!.map((a) => a.action));
    for (const action of ['agreement.generated', 'agreement.signed', 'agreement.downloaded', 'handover.pickup_recorded', 'handover.pickup', 'handover.return_recorded', 'handover.return', 'handover.photo_added']) {
      expect(actions, `audit entry ${action}`).toContain(action);
    }
    // The driver and their documents belong to the account, so their entries name the driver or document.
    const { data: allDocs } = await db.from('documents').select('id').eq('driver_id', driverId);
    const { data: driverAudit } = await db.from('audit_log').select('action').in('entity_id', [driverId, ...allDocs!.map((x) => x.id)]);
    const driverActions = new Set(driverAudit!.map((a) => a.action));
    for (const action of ['document.uploaded', 'driver.submitted', 'driver.correction_requested', 'driver.approved', 'document.viewed']) {
      expect(driverActions, `audit entry ${action}`).toContain(action);
    }

    // --- Other admin screens and the finished renter view fit the screen in both languages ---
    for (const path of ['/admin', '/admin/bookings', '/admin/calendar', '/admin/review', '/admin/fleet', '/admin/agreement', '/admin/settings', '/admin/audit']) {
      await admin.goto(path);
      await expectNoHorizontalOverflow(admin, `${path} (en)`);
    }
    await setLanguage(admin, 'ms');
    for (const path of ['/admin/calendar', '/admin/fleet', '/admin/settings']) {
      await admin.goto(path);
      await expectNoHorizontalOverflow(admin, `${path} (ms)`);
    }
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('next-completed')).toBeVisible();
    await setLanguage(renter, 'en');
    await expectNoHorizontalOverflow(renter, 'renter booking (en)');
    await renter.goto('/bookings');
    await expectNoHorizontalOverflow(renter, 'my bookings (en)');
  });

  test('a second booking reuses the approved driver and goes straight to signing', async () => {
    test.setTimeout(120_000);
    const { data: before } = await db.from('drivers').select('id', { count: 'exact' }).eq('owner_id', renterId);
    const second = await paidBooking(10, renterId);
    const url = `/bookings/${second.id}`;
    await renter.goto('/bookings');
    await setLanguage(renter, 'ms'); // the first journey ended in English

    // The same account driver is linked: no new driver, no new review.
    const { data: links } = await db.from('booking_drivers').select('driver_id, is_primary').eq('booking_id', second.id);
    expect(links).toEqual([{ driver_id: driverId, is_primary: true }]);
    expect((await db.from('drivers').select('id', { count: 'exact' }).eq('owner_id', renterId)).data).toHaveLength(before!.length);
    expect((await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('approved');

    await renter.goto(url);
    await expect(renter.getByTestId('next-sign')).toBeVisible();
    await expect(renter.getByTestId(`booking-driver-${driverId}`)).toContainText('Diluluskan');
    await signAgreement(renter, url);
    await renter.goto(url);
    await expect(renter.getByTestId('next-ready')).toBeVisible();
  });

  test('editing an approved driver who is on two upcoming bookings withdraws the approval, and neither booking is ready for pickup', async () => {
    test.setTimeout(120_000);
    const [second] = bookingIds.slice(1);
    const third = await paidBooking(20, renterId);
    await renter.goto(`/bookings/${third.id}`);
    await expect(renter.getByTestId('next-sign')).toBeVisible();

    // The renter changes the approved driver's phone number on the account.
    await renter.goto(`/account/drivers/${driverId}`);
    await expect(renter.getByTestId('approved-note')).toBeVisible();
    await renter.locator('#phone').fill('013-999 8888');
    await renter.getByRole('button', { name: 'Simpan butiran' }).click();
    await expect(renter.getByText('Butiran disimpan.')).toBeVisible();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('draft');

    for (const id of [second, third.id]) {
      await renter.goto(`/bookings/${id}`);
      await expect(renter.getByTestId('next-upload')).toBeVisible();
      await expect(renter.getByText('Sedia untuk diambil')).toHaveCount(0);
      await admin.goto(`/admin/bookings/${id}`);
      await expect(admin.locator('#status').getByText('Sedia untuk diambil')).toHaveCount(0);
      await expect(admin.locator('#handover').getByRole('button', { name: 'Simpan bacaan ambil' })).toHaveCount(0);
    }
    const { data: audit } = await db.from('audit_log').select('action').eq('entity_id', driverId).eq('action', 'driver.approval_withdrawn');
    expect(audit).toHaveLength(1);
  });
});
