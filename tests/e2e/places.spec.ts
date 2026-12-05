import { expect, test, type Browser, type Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { RUN, createCommunityCar, expectNoHorizontalOverflow, klIso, klLocal, serviceClient, setLanguage, signIn, testEmail } from './helpers';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const photo = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: JPEG });
const rm = (sen: number) => `RM${Math.floor(sen / 100).toLocaleString('en-MY')}${sen % 100 ? '.' + String(sen % 100).padStart(2, '0') : ''}`;
/** "RM1,234.50" in sen. */
const sen = (text: string) => Math.round(Number(text.replace(/[^\d.]/g, '')) * 100);
/** Waits for the page's requests to finish, so its client components are hydrated before they are used. */
const settled = (page: Page) => page.waitForLoadState('networkidle').catch(() => undefined);

/**
 * Handover places and a foreign licence, end to end, with the made-up places of the local stack (MAPS_FAKE=1):
 * the car is kept at the fake Bangi location (found from its 43650 postcode), and "Taman Bangi Avenue" is
 * 3,735 m from it by "road" (straight line × 1.3), so 4 started km.
 *
 * The admin fills the KLIA meeting points; the host turns on KLIA (RM50 each way) and delivery (RM10 + RM1.50/km,
 * up to 30 km) in the car form; the agreement drafts that name the places are published for the test. A renter
 * picks KLIA T1 with a flight for pickup and their address for the return, sees the delivery line and the total,
 * and is booked for exactly that total (book_vehicle and the Billplz callback's function, as checkout providers are
 * not called locally). The renter, the host and the admin see both places; the host sees the address once the
 * booking is confirmed, and the agreement names them. The renter's driver is Malaysian with a UK licence: the
 * permit is asked for, the admin cannot approve without it, and can once it is uploaded. Lastly a place outside
 * Malaysia is refused.
 *
 * Settings and agreement templates are put back afterwards. All records use *@example.test and are removed.
 */
const KLIA_TEXT = {
  klia_t1_instructions_ms: 'E2E: Jumpa tuan rumah di Pintu 3, Aras 3 (Ketibaan), KLIA T1.',
  klia_t1_instructions_en: 'E2E: Meet the host at Door 3, Level 3 (Arrivals), KLIA T1.',
  klia_t2_instructions_ms: 'E2E: Jumpa tuan rumah di Pintu 1, Aras 2 (Ketibaan), KLIA T2.',
  klia_t2_instructions_en: 'E2E: Meet the host at Door 1, Level 2 (Arrivals), KLIA T2.',
};
const SETTINGS_KEPT = [
  ...Object.keys(KLIA_TEXT),
  'community_bookings_enabled',
  'klia_fee_cap_sen',
  'delivery_base_fee_cap_sen',
  'delivery_per_km_cap_sen',
  'delivery_max_km_cap',
].join(', ');
const AVENUE = 'Bangi Avenue, 43650 Bandar Baru Bangi, Selangor, Malaysia';
const AVENUE_M = 3735;

type Template = { id: string; locale: string; version: number; status: string; body: string; published_at: string | null; published_by: string | null };

test.describe('handover places and a foreign licence', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  let car: Awaited<ReturnType<typeof createCommunityCar>> | null = null;
  let settingsBefore: Record<string, unknown> | null = null;
  /** Templates whose status the test changed, as they were. */
  const templatesBefore: Template[] = [];
  const publishedForTest: string[] = [];
  const bookingIds: string[] = [];
  const userIds: string[] = [];
  /** The admin account of the first test, deleted after every other account. */
  let adminUserId: string | null = null;
  const emails: string[] = [];
  let hostEmail = '';
  let from = '';
  let to = '';

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }

  test.beforeAll(async ({}, testInfo) => {
    db = serviceClient();
    const tag = `places${testInfo.project.name}`;
    car = await createCommunityCar(tag);
    hostEmail = testEmail(`host-${tag}`);
    emails.push(hostEmail);
    // The host form asks for the car's year; setting it here keeps the host's save from sending the car back to review.
    await db.from('vehicles').update({ model_year: Number(klLocal(0).slice(0, 4)) - 2 }).eq('id', car.id);
    from = klLocal(10, 10);
    to = klLocal(12, 10);

    const { data: settings } = await db.from('app_settings').select(SETTINGS_KEPT).eq('id', 1).single();
    settingsBefore = settings as Record<string, unknown> | null;
    // Community cars are bookable for this test only.
    await db.from('app_settings').update({ community_bookings_enabled: true }).eq('id', 1);

    // The agreement in force must name the places before KLIA or delivery is offered: the newest draft of each
    // language that does (20261206000400_agreement_place_drafts.sql) is published for the test, and put back after.
    const { data: templates } = await db.from('agreement_templates').select('id, locale, version, status, body, published_at, published_by');
    const all = (templates ?? []) as Template[];
    for (const locale of ['ms', 'en']) {
      const published = all.find((t) => t.locale === locale && t.status === 'published');
      if (published?.body.includes('{{pickup_place}}') && published.body.includes('{{return_place}}') && published.body.includes('{{delivery_fees}}')) continue;
      const draft = all
        .filter((t) => t.locale === locale && t.status === 'draft' && t.body.includes('{{pickup_place}}'))
        .sort((a, b) => b.version - a.version)[0];
      if (!draft) throw new Error(`No agreement draft naming the places in ${locale}. Have the migrations been applied?`);
      if (published) {
        templatesBefore.push(published);
        await db.from('agreement_templates').update({ status: 'archived' }).eq('id', published.id);
      }
      templatesBefore.push(draft);
      publishedForTest.push(draft.id);
      await db.from('agreement_templates').update({ status: 'published', published_at: new Date().toISOString() }).eq('id', draft.id);
    }
  });

  test.afterAll(async () => {
    if (!db) return;
    // Templates first: the one published for the test back to draft, then any it replaced back to published.
    for (const t of templatesBefore.filter((x) => publishedForTest.includes(x.id))) {
      await db.from('agreement_templates').update({ status: t.status, published_at: t.published_at, published_by: t.published_by }).eq('id', t.id);
    }
    for (const t of templatesBefore.filter((x) => !publishedForTest.includes(x.id))) {
      await db.from('agreement_templates').update({ status: t.status, published_at: t.published_at, published_by: t.published_by }).eq('id', t.id);
    }
    if (settingsBefore) await db.from('app_settings').update(settingsBefore).eq('id', 1);

    const walk = async (bucket: string, prefix: string) => {
      const { data } = await db.storage.from(bucket).list(prefix, { limit: 100 });
      for (const entry of data ?? []) {
        if (entry.id === null) await walk(bucket, `${prefix}/${entry.name}`);
        else await db.storage.from(bucket).remove([`${prefix}/${entry.name}`]);
      }
    };
    // Identity documents are stored under the account that owns the driver.
    for (const id of new Set(userIds)) await walk('renter-documents', id);
    if (bookingIds.length) await db.from('email_outbox').delete().in('booking_id', bookingIds);
    // A booking keeps its handover notes, so they go first.
    if (bookingIds.length) await db.from('handover_notes').delete().in('booking_id', bookingIds);
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    if (car) await car.remove();
    await db.from('email_outbox').delete().in('to_email', emails);
    // The renters and the host first, the admin last. A failed delete is warned about (id and message only) and does not fail
    // the run, as in the other specs: what is left on the local stack is removed by `cleanup:test-data`.
    const remove = async (id: string) => {
      const { error } = await db.auth.admin.deleteUser(id);
      if (error) console.warn(`[places.spec] could not delete test user ${id}: ${error.message}`);
    };
    for (const id of new Set(userIds)) if (id !== adminUserId) await remove(id);
    if (adminUserId) await remove(adminUserId);
  });

  test('KLIA pickup and address return: set up, quoted, booked, shown to all three, and a driver with a UK licence', async ({ browser }, testInfo) => {
    test.setTimeout(420_000);
    const tag = testInfo.project.name;
    const renterEmail = testEmail(`places-renter-${tag}`);
    const adminEmail = testEmail(`places-admin-${tag}`);
    emails.push(renterEmail, adminEmail);

    // --- Admin: the four KLIA meeting points, in Handover places (the local stack's made-up places are said to be so) ---
    const { page: admin, id: adminId } = await newPage(browser, adminEmail);
    adminUserId = adminId;
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    await admin.goto('/admin/settings#places');
    await expect(admin.getByTestId('maps-status')).toContainText('Ujian tempatan');
    await expect(admin.getByTestId('places-agreement-warning')).toHaveCount(0);
    for (const [name, text] of Object.entries(KLIA_TEXT)) await admin.locator(`#places-${name}`).fill(text);
    await admin.getByRole('button', { name: 'Simpan tempat serahan' }).click();
    await expect(admin.getByText('Tempat serahan disimpan.')).toBeVisible();
    expect((await db.from('app_settings').select(Object.keys(KLIA_TEXT).join(', ')).eq('id', 1).single()).data).toEqual(KLIA_TEXT);

    // --- Host: KLIA at RM50 each way, delivery at RM10 + RM1.50/km up to 30 km, through the car form ---
    const { page: host } = await newPage(browser, hostEmail);
    await host.goto(`/host/cars/${car!.id}`);
    await expect(host.getByTestId('car-status')).toContainText('Disenaraikan');
    await host.getByLabel('Tawarkan ambil dan pulang di KLIA (T1 dan T2)').check();
    await host.locator('#car-klia_fee').fill('50');
    await host.getByLabel('Tawarkan penghantaran ke alamat penyewa').check();
    await host.locator('#car-delivery_base_fee').fill('10');
    await host.locator('#car-delivery_per_km').fill('1.50');
    await host.locator('#car-delivery_max_km').fill('30');
    await host.getByRole('button', { name: 'Simpan', exact: true }).click();
    await expect(host.getByRole('status').filter({ hasText: /^Kereta disimpan\./ })).toBeVisible();
    const { data: saved } = await db
      .from('vehicles')
      .select('listing_status, klia_enabled, klia_fee_sen, delivery_enabled, delivery_base_fee_sen, delivery_per_km_sen, delivery_max_km, home_lat, home_lng')
      .eq('id', car!.id)
      .single();
    // Not a reviewed change: the car stays listed, and its address was found on the (made-up) map.
    expect(saved).toMatchObject({
      listing_status: 'listed', klia_enabled: true, klia_fee_sen: 5000, delivery_enabled: true, delivery_base_fee_sen: 1000, delivery_per_km_sen: 150, delivery_max_km: 30,
    });
    expect(saved!.home_lat).not.toBeNull();
    expect(saved!.home_lng).not.toBeNull();

    // --- Renter: the car page lists both, and the book page prices KLIA T1 with a flight and the address return ---
    const { page: renter, id: renterId } = await newPage(browser, renterEmail);
    await renter.goto(`/cars/${car!.id}`);
    await expect(renter.getByTestId('car-places')).toContainText('KLIA T1/T2: RM50 sehala');
    await expect(renter.getByTestId('car-places')).toContainText('Penghantaran ke alamat anda: RM10 + RM1.50/km, sehingga 30 km');
    await renter.locator('input[name="from"]').fill(from);
    await renter.locator('input[name="to"]').fill(to);
    await renter.locator('input[name="from"]').locator('xpath=ancestor::form').locator('button[type="submit"]').click();
    await expect(renter).toHaveURL(/\/book\?/);
    await expect(renter.getByTestId('place-picker')).toBeVisible();
    await expect(renter.getByTestId('delivery')).toHaveCount(0);
    const rentalOnly = sen(await renter.getByTestId('pay-now').innerText());

    // KLIA T1: the price waits for the flight.
    // Each choice sends the form from its onChange, so the page must be hydrated before a place is picked.
    await settled(renter);
    await renter.getByTestId('pickup-place').getByLabel('KLIA Terminal 1 · RM50').check();
    await expect(renter).toHaveURL(/pickup=klia_t1/);
    await expect(renter.locator('main')).toContainText('Masukkan nombor penerbangan dan masa mendarat anda');
    await renter.locator('input[name="flight"]').fill('mh 123');
    const arrives = klLocal(10, 9);
    await renter.locator('input[name="arrives"]').fill(arrives);
    await renter.getByTestId('update-places').click();
    await expect(renter.getByTestId('delivery')).toHaveText('RM50');

    // The address return: searched, picked from the suggestions, priced on the server.
    await settled(renter);
    await renter.getByTestId('return-place').getByLabel(/^Alamat anda · RM10 \+ RM1\.50\/km, sehingga 30 km$/).check();
    await expect(renter).toHaveURL(/return=address/);
    await expect(renter.locator('main')).toContainText('Cari alamat anda dan pilih daripada cadangan');
    await settled(renter);
    // The search is a combobox with a listbox, driven here from the keyboard: Down highlights, Escape closes, Enter picks.
    const search = renter.getByTestId('return-place').getByRole('combobox');
    await expect(search).toHaveAttribute('aria-autocomplete', 'list');
    await expect(search).toHaveAttribute('aria-expanded', 'false');
    await search.fill('Bangi Avenue');
    const option = renter.getByRole('listbox').getByRole('option', { name: /Taman Bangi Avenue/ });
    await expect(option).toBeVisible();
    await expect(search).toHaveAttribute('aria-expanded', 'true');
    await expect(option).toHaveAttribute('aria-selected', 'false');
    await search.press('ArrowDown');
    await expect(option).toHaveAttribute('aria-selected', 'true');
    expect(await search.getAttribute('aria-activedescendant')).toBe(await option.getAttribute('id'));
    expect(await search.getAttribute('aria-controls')).toBe(await renter.getByRole('listbox').getAttribute('id'));
    await search.press('Escape');
    await expect(renter.getByRole('listbox')).toHaveCount(0);
    await expect(search).toHaveAttribute('aria-expanded', 'false');
    // Typing again searches again; Enter with nothing highlighted sends nothing, Enter on the highlighted one picks it.
    // The old suggestions show at once; the refetch 300 ms later resets the highlight, so wait for its answer first.
    const refetched = renter.waitForResponse((response) => response.url().includes('/api/places/autocomplete') && response.status() === 200);
    await search.fill('Bangi Avenue ');
    await refetched;
    await expect(option).toBeVisible();
    await expect(option).toHaveAttribute('aria-selected', 'false');
    await search.press('Enter');
    await expect(renter).toHaveURL(/return=address/);
    await expect(renter.getByTestId('return-address')).toHaveCount(0);
    await search.press('ArrowDown');
    await expect(option).toHaveAttribute('aria-selected', 'true');
    await search.press('Enter');
    await expect(renter).toHaveURL(/return_pid=fake%3Abangi-2|return_pid=fake:bangi-2/);
    await expect(renter.getByTestId('return-address')).toHaveText(`${AVENUE} · 4 km dari kereta ikut jalan raya`);
    // RM50 to KLIA, RM10 + 4 km × RM1.50 = RM16 to the address.
    await expect(renter.getByTestId('delivery')).toHaveText('RM66');
    await expect(renter.locator('.row-line', { has: renter.getByTestId('delivery') })).toContainText('Tempat ambil: KLIA Terminal 1');
    await expect(renter.locator('.row-line', { has: renter.getByTestId('delivery') })).toContainText(`Tempat pulang: ${AVENUE}`);
    const shownTotal = sen(await renter.getByTestId('pay-now').innerText());
    expect(shownTotal).toBe(rentalOnly + 6600);
    await expectNoHorizontalOverflow(renter, 'book page with places (ms)');
    await setLanguage(renter, 'en');
    await expect(renter.getByTestId('return-address')).toHaveText(`${AVENUE} · 4 km from the car by road`);
    await expect(renter.getByTestId('delivery')).toHaveText('RM66');
    await expectNoHorizontalOverflow(renter, 'book page with places (en)');
    await setLanguage(renter, 'ms');

    // --- The booking, for exactly the total shown, then paid through the Billplz callback's function ---
    const trip = {
      pickup: { place: 'klia_t1' },
      return: { place: 'address', address: AVENUE, place_id: 'fake:bangi-2', distance_m: AVENUE_M },
      flight_number: 'MH123',
      flight_arrives_at: klIso(arrives),
    };
    const { data: hold, error } = await db.rpc('book_vehicle', {
      p_vehicle_id: car!.id, p_starts_at: klIso(from), p_ends_at: klIso(to),
      p_name: 'Aina Binti Ali', p_email: renterEmail, p_phone: '012-345 6789', p_locale: 'ms', p_renter_id: renterId,
      p_cancellation_terms: '', p_mode: 'instant', p_trip: trip, p_expected_total_sen: shownTotal,
    });
    if (error) throw new Error(`Could not create the test booking: ${error.message}`);
    const bookingId = hold.booking_id as string;
    bookingIds.push(bookingId);
    const bill = `bill_e2e_${RUN}_${bookingId}`;
    const { error: paymentError } = await db.from('payments').insert({ booking_id: bookingId, provider: 'billplz', checkout_session_id: bill, amount_sen: shownTotal, status: 'open' });
    if (paymentError) throw new Error(`Could not create the test payment: ${paymentError.message}`);
    const paid = await db.rpc('record_payment_success', { p_booking_id: bookingId, p_checkout_session_id: bill, p_payment_intent_id: bill, p_amount_sen: shownTotal });
    expect(paid.data).toBe('paid');
    expect((await db.from('bookings').select('status, pickup_place, return_place, pickup_fee_sen, return_fee_sen, total_sen').eq('id', bookingId).single()).data).toEqual({
      status: 'confirmed', pickup_place: 'klia_t1', return_place: 'address', pickup_fee_sen: 5000, return_fee_sen: 1600, total_sen: shownTotal,
    });

    // --- Renter: both places, the flight and the delivery fees on the booking ---
    const bookingUrl = `/bookings/${bookingId}`;
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('pickup-place')).toHaveText('KLIA Terminal 1');
    await expect(renter.getByTestId('arriving-flight')).toContainText('MH123');
    await expect(renter.getByTestId('return-place')).toHaveText(AVENUE);
    await expect(renter.getByTestId('delivery-amount')).toHaveText('RM66');
    await expect(renter.getByTestId('total-amount')).toHaveText(rm(shownTotal));
    await expectNoHorizontalOverflow(renter, 'renter booking with places (ms)');

    // --- Host: the places, the fees and, the booking being confirmed, the renter's address ---
    await host.goto(`/host/bookings/${bookingId}`);
    await expect(host.getByTestId('trip-pickup-place')).toContainText('KLIA Terminal 1');
    await expect(host.getByTestId('trip-pickup-place')).toContainText('Caj RM50');
    await expect(host.getByTestId('trip-arriving-flight')).toContainText('MH123');
    await expect(host.getByTestId('trip-return-place')).toContainText(AVENUE);
    await expect(host.getByTestId('trip-return-place')).toContainText('4 km melalui jalan raya · Caj RM16');
    await expectNoHorizontalOverflow(host, 'host booking with places (ms)');

    // --- Admin: the same ---
    await admin.goto(`/admin/bookings/${bookingId}`);
    await expect(admin.getByTestId('trip-pickup-place')).toContainText('KLIA Terminal 1');
    await expect(admin.getByTestId('trip-arriving-flight')).toContainText('MH123');
    await expect(admin.getByTestId('trip-return-place')).toContainText(AVENUE);
    await expect(admin.getByTestId('trip-return-place')).toContainText('Caj RM16');
    await expectNoHorizontalOverflow(admin, 'admin booking with places (ms)');

    // --- Renter: the main driver is Malaysian with a UK licence, so the permit is asked for ---
    const { data: link } = await db.from('booking_drivers').select('driver_id').eq('booking_id', bookingId).eq('is_primary', true).single();
    const driverId = link!.driver_id as string;
    const driverUrl = `/account/drivers/${driverId}?booking=${bookingId}`;
    await renter.goto(driverUrl);
    await expect(renter.getByTestId('permit-slot')).toHaveCount(0);
    await renter.locator('#id_number').fill('900101-10-1234');
    await renter.locator('#date_of_birth').fill('1990-01-01');
    await renter.locator('#address').fill('1 Jalan Contoh, 43650 Bandar Baru Bangi');
    await renter.locator('#licence_number').fill('UK1234567');
    await renter.locator('#licence_expiry').fill('2035-01-01');
    await renter.locator('#nationality').selectOption('MY');
    await renter.locator('#licence_country').selectOption('GB');
    await renter.getByRole('button', { name: 'Simpan butiran' }).click();
    await expect(renter.getByText('Butiran disimpan.')).toBeVisible();
    await renter.reload();
    const permitSlot = renter.getByTestId('permit-slot');
    await expect(permitSlot).toContainText('Lesen anda dikeluarkan di luar ASEAN');
    for (const kind of ['identity', 'licence'] as const) {
      const box = renter.getByTestId(`doc-${kind}`);
      await box.locator('input[type="file"]').setInputFiles(photo(`${kind}.jpg`));
      await expect(box.getByText('Dimuat naik').first()).toBeVisible({ timeout: 30_000 });
    }
    await renter.reload();
    // Without the permit the driver cannot be sent for review.
    await expect(renter.getByRole('button', { name: 'Hantar untuk semakan' })).toBeDisabled();
    await expectNoHorizontalOverflow(renter, 'driver with a permit slot (ms)');
    await setLanguage(renter, 'en');
    await expect(permitSlot).toContainText('outside ASEAN');
    await expectNoHorizontalOverflow(renter, 'driver with a permit slot (en)');
    await setLanguage(renter, 'ms');
    expect((await db.from('drivers').select('nationality, licence_country, status').eq('id', driverId).single()).data).toEqual({
      nationality: 'MY', licence_country: 'GB', status: 'draft',
    });

    // --- Admin: the renter's page will not send it, so it is put up for review directly to check the admin's
    // side: the permit is shown as needed and missing, and approving is refused, even from a page that offers it ---
    const now = new Date().toISOString();
    await db.from('drivers').update({ status: 'submitted', submitted_at: now, updated_at: now }).eq('id', driverId);
    const reviewUrl = `/admin/review/${driverId}`;
    await admin.goto(reviewUrl);
    const verification = admin.locator('#verification');
    await expect(admin.getByTestId('driver-permit')).toHaveText('Permit diperlukan');
    await expect(verification).toContainText('Tiada: Permit memandu antarabangsa');
    const approve = verification.getByRole('button', { name: 'Luluskan pemandu' });
    await expect(approve).toBeDisabled();
    // The approval form sent anyway (as from a page opened before the rule): the server refuses it.
    await approve.evaluate((button) => (button as HTMLButtonElement).form!.requestSubmit());
    await expect(verification.getByRole('alert')).toContainText('memerlukan permit memandu antarabangsa');
    expect((await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('submitted');
    await expectNoHorizontalOverflow(admin, 'review with a permit needed (ms)');

    // The admin asks for the permit; the renter uploads it and sends the driver again; the admin approves.
    await admin.goto(reviewUrl);
    await verification.getByText('Minta pembetulan').click();
    await verification.getByLabel(/Apa yang perlu dibetulkan/).fill('Sila muat naik permit memandu antarabangsa anda.');
    await verification.getByRole('button', { name: 'Hantar permintaan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('correction_requested');

    await renter.goto(driverUrl);
    await expect(renter.getByTestId('correction-reason')).toContainText('permit memandu antarabangsa');
    const permit = renter.getByTestId('doc-permit');
    await permit.locator('input[type="file"]').setInputFiles(photo('permit.jpg'));
    await expect(permit.getByText('Dimuat naik').first()).toBeVisible({ timeout: 30_000 });
    expect((await db.from('documents').select('kind, variant').eq('driver_id', driverId).eq('status', 'active').order('variant')).data).toEqual(
      expect.arrayContaining([{ kind: 'licence', variant: 'permit' }, { kind: 'licence', variant: 'main' }, { kind: 'identity', variant: 'main' }]),
    );
    await renter.reload();
    await renter.getByRole('button', { name: 'Hantar untuk semakan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('submitted');
    await expect(renter).toHaveURL(new RegExp(`${bookingUrl}$`));

    await admin.goto(reviewUrl);
    await expect(verification).not.toContainText('Tiada:');
    await verification.getByRole('button', { name: 'Luluskan pemandu' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('approved');

    // --- The agreement names both places and the delivery fees; the host sees where the licence is from ---
    await expect.poll(async () => (await db.from('agreements').select('status').eq('booking_id', bookingId).maybeSingle()).data?.status).toBe('pending_signature');
    await renter.goto(`${bookingUrl}/agreement`);
    const body = renter.getByTestId('agreement-body');
    await expect(body).toContainText('Tempat ambil: KLIA Terminal 1');
    await expect(body).toContainText(`Tempat pulang: ${AVENUE}`);
    await expect(body).toContainText('Bayaran penghantaran: RM66');
    await host.goto(`/host/bookings/${bookingId}`);
    const uk = new Intl.DisplayNames(['ms'], { type: 'region', fallback: 'code' }).of('GB')!;
    await expect(host.getByTestId('host-driver-licence-country')).toContainText(uk);
  });

  test('an address outside Malaysia is refused with a reason', async ({ browser }, testInfo) => {
    const renterEmail = testEmail(`places-abroad-${testInfo.project.name}`);
    emails.push(renterEmail);
    const { page: renter } = await newPage(browser, renterEmail);
    // Dates nobody has booked (the first test booked `from` to `to`), so a missing price is the refusal and not a taken car.
    const freeFrom = klLocal(20, 10);
    const freeTo = klLocal(22, 10);
    await renter.goto(`/book?car=${car!.id}&from=${freeFrom}&to=${freeTo}&pickup=host&return=host`);
    await expect(renter.getByTestId('pay-now')).toBeVisible();
    // The made-up Singapore place is never suggested; it is reached by its id, as a link with it would be.
    await renter.goto(`/book?car=${car!.id}&from=${freeFrom}&to=${freeTo}&pickup=host&return=address&return_pid=fake:singapore`);
    await expect(renter.locator('main')).toContainText('Alamat ini di luar Malaysia. Pilih alamat di Malaysia.');
    await expect(renter.getByTestId('place-picker')).toBeVisible();
    await expect(renter.getByTestId('pay-now')).toHaveCount(0);
    await expectNoHorizontalOverflow(renter, 'address abroad (ms)');
    await setLanguage(renter, 'en');
    await expect(renter.locator('main')).toContainText('This address is outside Malaysia. Choose an address in Malaysia.');
    await setLanguage(renter, 'ms');
  });
});
