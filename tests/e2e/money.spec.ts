import { expect, test, type Browser, type Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { RUN, businessSerenaId, createCommunityCar, expectNoHorizontalOverflow, serviceClient, setLanguage, signIn, testEmail } from './helpers';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const photo = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: JPEG });

/**
 * A refund of a Billplz payment is a bank transfer the admin makes. The admin asks for a deposit refund,
 * which waits; the renter is asked for bank details and adds them; the admin sees them in the refund queue,
 * records the transfer's reference, and the renter is told. Then a refund on a guest booking, which has no
 * account to hold bank details, can still be marked paid. Then the deposit going back after the car is
 * returned: by itself after the waiting time, or held when the return had a problem until the admin releases it.
 * Then a community host's earning: recorded when the car is back, paid out by the admin, seen as paid by the host.
 *
 * The Billplz payment is simulated by the database function the Billplz callback calls. All records use
 * *@example.test and are removed afterwards (scripts/cleanup-test-data.mjs removes them too).
 */
const ACCOUNT_NO_TYPED = '1234 5678-9012';
const ACCOUNT_NO = '123456789012';

test.describe('refunds by bank transfer', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  let month = 0;
  const bookingIds: string[] = [];
  const userIds: string[] = [];
  const emails: string[] = [];
  let renterEmail = '';
  let adminEmail = '';
  let guestEmail = '';
  let renterId = '';
  let renterPage: Page;
  let adminPage: Page;
  let communityCar: Awaited<ReturnType<typeof createCommunityCar>> | null = null;

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }

  /** A booking of the business Serena (or the car given) on days `day`..`day + days` of the test month, paid through Billplz. */
  async function billplzBooking(day: number, email: string, renter: string | null, vehicleId?: string, days = 1): Promise<{ id: string; reference: string }> {
    const start = new Date(Date.UTC(2034, month, day, 2)).toISOString();
    const end = new Date(Date.UTC(2034, month, day + days, 2)).toISOString();
    const { data: hold, error } = await db.rpc('create_vehicle_hold', {
      p_vehicle_id: vehicleId ?? (await businessSerenaId()), p_starts_at: start, p_ends_at: end,
      p_name: 'Aina Binti Ali', p_email: email, p_phone: '012-345 6789', p_locale: 'ms', p_renter_id: renter,
    });
    if (error) throw new Error(`Could not create the test booking: ${error.message}`);
    bookingIds.push(hold.booking_id);
    // The checkout row is made first, as the app does; the callback then confirms the bill.
    const bill = `bill_e2e_${RUN}_${hold.booking_id}`;
    const { error: paymentError } = await db.from('payments').insert({ booking_id: hold.booking_id, provider: 'billplz', checkout_session_id: bill, amount_sen: hold.quote.total_sen, status: 'open' });
    if (paymentError) throw new Error(`Could not create the test payment: ${paymentError.message}`);
    const paid = await db.rpc('record_payment_success', { p_booking_id: hold.booking_id, p_checkout_session_id: bill, p_payment_intent_id: bill, p_amount_sen: hold.quote.total_sen });
    expect(paid.data).toBe('paid');
    return { id: hold.booking_id, reference: hold.reference };
  }

  /** The pickup is arranged directly; the return goes through the admin's page: readings, four photos, confirm. */
  async function confirmReturn(admin: Page, adminUser: string, id: string, problem?: string): Promise<void> {
    const { error } = await db.from('handovers').insert({ booking_id: id, kind: 'pickup', mileage_km: 1000, fuel_eighths: 8, recorded_by: adminUser, completed_at: new Date().toISOString() });
    expect(error).toBeNull();
    await db.from('bookings').update({ rental_status: 'picked_up' }).eq('id', id);
    await admin.goto(`/admin/bookings/${id}`);
    const section = admin.locator('#handover-return');
    await section.getByLabel('Odometer (km)').fill('1250');
    if (problem) {
      await section.getByLabel('Ada masalah', { exact: false }).check();
      await section.getByLabel('Terangkan masalah').fill(problem);
    }
    await section.getByRole('button', { name: 'Simpan bacaan pulang' }).click();
    await expect(admin.getByTestId('handover-return-status')).toContainText('Belum disahkan');
    await section.locator('input[type="file"]').setInputFiles([1, 2, 3, 4].map((n) => photo(`return-${n}.jpg`)));
    await expect(admin.getByTestId('handover-return-photo')).toHaveCount(4);
    await section.getByRole('button', { name: 'Sahkan pemulangan' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The refreshed page comes back with the action's answer, once the deposit's release or hold and the host's earning are set too.
    await expect(admin.getByTestId('handover-return-status')).toContainText('Disahkan');
    expect((await db.from('bookings').select('rental_status').eq('id', id).single()).data?.rental_status).toBe('returned');
  }

  test.beforeAll(async ({}, testInfo) => {
    db = serviceClient();
    const tag = testInfo.project.name;
    month = tag === 'phone' ? 3 : 5; // keep the two projects on different dates
    renterEmail = testEmail(`bank-renter-${tag}`);
    adminEmail = testEmail(`bank-admin-${tag}`);
    guestEmail = testEmail(`bank-guest-${tag}`);
    emails.push(renterEmail, adminEmail, guestEmail);
  });

  test.afterAll(async () => {
    if (!db) return;
    if (bookingIds.length) {
      const { data: photos } = await db.from('handover_photos').select('storage_path').in('booking_id', bookingIds);
      if (photos?.length) await db.storage.from('handover-photos').remove(photos.map((p) => p.storage_path as string));
    }
    // Refunds, payments, the deposit ledger and host earnings go with their booking; bank details go with the account.
    // A booking keeps its handover notes, so they go first.
    if (bookingIds.length) await db.from('handover_notes').delete().in('booking_id', bookingIds);
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    // The community host's payouts go with the host, before the admin who recorded them.
    if (communityCar) await communityCar.remove();
    await db.from('email_outbox').delete().in('to_email', emails);
    for (const id of new Set(userIds)) await db.auth.admin.deleteUser(id);
  });

  test('a Billplz deposit refund waits for bank details, the renter adds them, the admin marks it paid', async ({ browser }) => {
    test.setTimeout(180_000);

    ({ page: renterPage, id: renterId } = await newPage(browser, renterEmail));
    const adminSession = await newPage(browser, adminEmail);
    adminPage = adminSession.page;
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminSession.id);
    const { id: bookingId, reference } = await billplzBooking(1, renterEmail, renterId);
    const bookingUrl = `/bookings/${bookingId}`;
    const adminBookingUrl = `/admin/bookings/${bookingId}`;
    expect((await db.from('payments').select('provider').eq('booking_id', bookingId).single()).data?.provider).toBe('billplz');

    // --- Bank details need an account: signed out goes to the sign-in page and comes back; the queue is for admins ---
    const anonymous = await (await browser.newContext()).newPage();
    await anonymous.goto('/account/bank');
    await expect(anonymous).toHaveURL(/\/sign-in\?next=%2Faccount%2Fbank/);
    await anonymous.context().close();
    await renterPage.goto('/admin/refunds');
    await expect(renterPage).not.toHaveURL(/\/admin/);

    // --- Admin: asks for a refund of the deposit; the payment was Billplz, so it waits for a bank transfer ---
    await adminPage.goto(adminBookingUrl);
    await adminPage.locator('#payment summary', { hasText: 'Buat bayaran balik' }).click();
    await adminPage.locator('#refund-purpose').selectOption('deposit');
    await adminPage.locator('#refund-amount').fill('500');
    await adminPage.locator('#refund-reason').fill('Kereta dipulangkan dalam keadaan baik');
    await adminPage.getByRole('button', { name: 'Semak bayaran balik' }).click();
    await adminPage.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(adminPage.getByText('menunggu pindahan bank').first()).toBeVisible();

    const { data: refund } = await db.from('refunds').select('id, status, purpose, amount_sen, transfer_reference').eq('booking_id', bookingId).single();
    expect(refund).toMatchObject({ status: 'pending', purpose: 'deposit', amount_sen: 50000, transfer_reference: null });
    const refundId = refund!.id as string;
    // The renter was asked for bank details and the admin told; nothing says the refund was paid.
    const queued = async () => ((await db.from('email_outbox').select('template, to_email').eq('booking_id', bookingId)).data ?? []).map((e) => e.template).sort();
    expect(await queued()).toContain('refund_bank_details_needed');
    expect(await queued()).toContain('admin_refund_pending');
    expect(await queued()).not.toContain('refund_issued');

    // --- Admin: the refund is in the queue, with no bank details given yet ---
    await adminPage.goto('/admin/refunds');
    const row = adminPage.getByTestId(`refund-${refundId}`);
    await expect(row).toContainText(reference);
    await expect(row).toContainText('RM500');
    await expect(row).toContainText('Deposit');
    await expect(row).toContainText('Kereta dipulangkan dalam keadaan baik');
    await expect(row.getByTestId('bank-missing')).toContainText('Belum diberikan / Not given yet');
    await expect(row.getByTestId('bank-account-no')).toHaveCount(0);
    await expectNoHorizontalOverflow(adminPage, 'refund queue (ms)');
    // The admin's Today page counts it and links to the queue.
    await adminPage.goto('/admin');
    await expect(adminPage.locator('#refunds').locator(`a[href="/admin/refunds#refund-${refundId}"]`)).toContainText(reference);

    // --- Renter: sees the refund is waiting, with a link to add bank details ---
    await renterPage.goto(bookingUrl);
    const waiting = renterPage.getByTestId('refund-waiting');
    await expect(waiting).toContainText('Bayaran balik RM500 sedang menunggu pemindahan bank');
    await expectNoHorizontalOverflow(renterPage, 'renter booking with a waiting refund (ms)');
    await renterPage.getByTestId('refund-add-bank').click();
    await expect(renterPage).toHaveURL(/\/account\/bank$/);

    // A short account number is refused and nothing is saved.
    await renterPage.locator('#bank_name').fill('Maybank');
    await renterPage.locator('#account_name').fill('Aina Binti Ali');
    await renterPage.locator('#account_no').fill('12345');
    await renterPage.getByRole('button', { name: 'Simpan butiran bank' }).click();
    await expect(renterPage.getByTestId('bank-error')).toContainText('6 hingga 20 digit');
    expect((await db.from('renter_bank_details').select('user_id').eq('user_id', renterId)).data).toEqual([]);
    await expectNoHorizontalOverflow(renterPage, 'bank details (ms)');

    // Spaces and dashes are dropped; only the digits are kept.
    await renterPage.locator('#account_no').fill(ACCOUNT_NO_TYPED);
    await renterPage.getByRole('button', { name: 'Simpan butiran bank' }).click();
    await expect(renterPage.getByTestId('bank-saved')).toBeVisible();
    expect((await db.from('renter_bank_details').select('bank_name, account_name, account_no').eq('user_id', renterId).single()).data).toEqual({
      bank_name: 'Maybank', account_name: 'Aina Binti Ali', account_no: ACCOUNT_NO,
    });
    // Back on the account pages, the saved details are there to edit.
    await renterPage.goto('/account');
    await renterPage.locator('a[href="/account/bank"]').click();
    await expect(renterPage.locator('#account_no')).toHaveValue(ACCOUNT_NO);
    await setLanguage(renterPage, 'en');
    await expectNoHorizontalOverflow(renterPage, 'bank details (en)');
    await setLanguage(renterPage, 'ms');
    // The waiting notice is still there, without the link now that details are saved.
    await renterPage.goto(bookingUrl);
    await expect(renterPage.getByTestId('refund-waiting')).toContainText('RM500');
    await expect(renterPage.getByTestId('refund-add-bank')).toHaveCount(0);

    // The refused attempt left no trace, and the save was audited without the values.
    const { data: saves } = await db.from('audit_log').select('action, metadata, entity_id').eq('actor_id', renterId).eq('action', 'bank_details.saved');
    expect(saves).toEqual([{ action: 'bank_details.saved', metadata: {}, entity_id: renterId }]);

    // --- Admin: the queue now shows the bank details, the account number only here ---
    await adminPage.goto('/admin/refunds');
    await expect(row.getByTestId('bank-missing')).toHaveCount(0);
    await expect(row).toContainText('Maybank');
    await expect(row).toContainText('Aina Binti Ali');
    await expect(row.getByTestId('bank-account-no')).toHaveText(ACCOUNT_NO);
    for (const path of ['/admin', adminBookingUrl, '/admin/bookings', '/admin/audit']) {
      await adminPage.goto(path);
      expect(await adminPage.content(), `${path} must not show the account number`).not.toContain(ACCOUNT_NO);
    }

    // --- Admin: records the transfer (it needs a reference) ---
    await adminPage.goto('/admin/refunds');
    const reference_ = `TRF-${RUN.toUpperCase()}`;
    await row.getByLabel('Rujukan pindahan bank').fill(reference_);
    await row.getByRole('button', { name: 'Tandakan telah dibayar' }).click();
    await adminPage.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The paid refund leaves the queue and shows under "Dibayar baru-baru ini" with its reference.
    await expect(adminPage.getByTestId(`refund-${refundId}`)).toHaveCount(0);
    await expect(adminPage.getByTestId(`paid-${refundId}`)).toContainText(reference_);
    await expect(adminPage.getByTestId(`paid-${refundId}`)).toContainText(reference);

    // --- The books: succeeded with the reference and who did it; the returned deposit is in the ledger ---
    const { data: done } = await db.from('refunds').select('status, transfer_reference, completed_by, completed_at').eq('id', refundId).single();
    expect(done).toMatchObject({ status: 'succeeded', transfer_reference: reference_, completed_by: adminSession.id });
    expect(done!.completed_at).toBeTruthy();
    const { data: ledger } = await db.from('deposit_transactions').select('kind, amount_sen, method').eq('booking_id', bookingId).order('created_at');
    expect(ledger).toEqual([{ kind: 'collected', amount_sen: 50000, method: 'online' }, { kind: 'returned', amount_sen: 50000, method: 'refund' }]);
    expect((await db.from('bookings').select('deposit_status, payment_status').eq('id', bookingId).single()).data).toEqual({ deposit_status: 'settled', payment_status: 'paid' });

    // The renter is told once, naming the deposit, the bank transfer and the reference.
    const { data: issued } = await db.from('email_outbox').select('data, to_email').eq('booking_id', bookingId).eq('template', 'refund_issued');
    expect(issued).toHaveLength(1);
    expect(issued![0]).toMatchObject({ to_email: renterEmail, data: { purpose: 'deposit', transfer_reference: reference_, amount_sen: 50000 } });

    // Nowhere but the bank details table is the account number: not the audit log, the emails or the payments.
    const everywhere = JSON.stringify([
      (await db.from('audit_log').select('*').or(`actor_id.in.(${renterId},${adminSession.id}),booking_id.eq.${bookingId}`)).data,
      (await db.from('email_outbox').select('*').eq('booking_id', bookingId)).data,
    ]);
    expect(everywhere).not.toContain(ACCOUNT_NO);
    expect(everywhere).not.toContain(ACCOUNT_NO_TYPED);
    const { data: actions } = await db.from('audit_log').select('action').eq('booking_id', bookingId);
    expect(actions!.map((a) => a.action)).toEqual(expect.arrayContaining(['refund.requested', 'refund.completed', 'refund.transfer_recorded']));

    // --- Renter: the waiting notice is gone and the refund shows as issued; the queue fits in English too ---
    await renterPage.goto(bookingUrl);
    await expect(renterPage.getByTestId('refund-waiting')).toHaveCount(0);
    await expect(renterPage.getByText('Bayaran balik RM500 telah dibuat')).toBeVisible();
    await setLanguage(adminPage, 'en');
    await adminPage.goto('/admin/refunds');
    await expect(adminPage.getByRole('heading', { name: 'Refunds waiting for a bank transfer' })).toBeVisible();
    await expectNoHorizontalOverflow(adminPage, 'refund queue (en)');
    await setLanguage(adminPage, 'ms');
  });

  test('a refund on a guest booking shows the guest’s contact details and can still be marked paid', async () => {
    test.setTimeout(120_000);
    const { id: bookingId, reference } = await billplzBooking(10, guestEmail, null);
    const requested = await db.rpc('request_booking_refund', {
      p_booking_id: bookingId, p_purpose: 'rental', p_amount_sen: 20000, p_reason: 'Tempahan dibatalkan', p_idempotency_key: `e2e-${RUN}-${bookingId}`, p_actor: userIds[1],
    });
    expect(requested.error).toBeNull();
    const refundId = requested.data.refund_id as string;

    await adminPage.goto('/admin/refunds');
    const row = adminPage.getByTestId(`refund-${refundId}`);
    await expect(row).toContainText(reference);
    await expect(row).toContainText('RM200');
    await expect(row).toContainText('Aina Binti Ali');
    await expect(row).toContainText(guestEmail);
    await expect(row).toContainText('012-345 6789');
    await expect(row.getByTestId('bank-guest')).toHaveText('Tempahan tetamu: hubungi penyewa untuk butiran bank / Guest booking: contact the renter for bank details');
    await expect(row.getByTestId('bank-account-no')).toHaveCount(0);

    // A transfer cannot be recorded without its reference.
    const input = row.getByLabel('Rujukan pindahan bank');
    await expect(input).toHaveAttribute('required', '');
    await input.fill('TRF-GUEST');
    await row.getByRole('button', { name: 'Tandakan telah dibayar' }).click();
    await adminPage.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(adminPage.getByTestId(`paid-${refundId}`)).toContainText('TRF-GUEST');
    await expect(adminPage.getByTestId(`refund-${refundId}`)).toHaveCount(0);

    const { data: done } = await db.from('refunds').select('status, transfer_reference').eq('id', refundId).single();
    expect(done).toEqual({ status: 'succeeded', transfer_reference: 'TRF-GUEST' });
    const { data: guestMail } = await db.from('email_outbox').select('to_email, data').eq('booking_id', bookingId).eq('template', 'refund_issued');
    expect(guestMail).toEqual([{ to_email: guestEmail, data: { amount_sen: 20000, reason: 'Tempahan dibatalkan', purpose: 'rental', transfer_reference: 'TRF-GUEST' } }]);
    // A rental refund is part of the payment: the booking is partly refunded.
    expect((await db.from('bookings').select('payment_status, refunded_sen').eq('id', bookingId).single()).data).toEqual({ payment_status: 'partially_refunded', refunded_sen: 20000 });
  });

  test('a return with no problem releases the deposit after the waiting time; a return with a problem holds it until the admin releases it, less a deduction', async ({ browser, request }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`release-renter-${tag}`);
    const adminMail = testEmail(`release-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { page: renter, id: renterUser } = await newPage(browser, renterMail);
    const { page: admin, id: adminUser } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminUser);

    // The scheduled task, as Coolify calls it every minute.
    const tick = async () => {
      const response = await request.post('/api/cron/tick', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
      expect(response.status()).toBe(200);
      return (await response.json()) as { deposits: number };
    };
    const booking = async (id: string) =>
      (await db.from('bookings').select('rental_status, deposit_status, deposit_release_at, deposit_hold').eq('id', id).single()).data!;
    const depositRefunds = async (id: string) =>
      (await db.from('refunds').select('amount_sen, status, idempotency_key').eq('booking_id', id).eq('purpose', 'deposit')).data ?? [];
    const returnCar = (id: string, problem?: string) => confirmReturn(admin, adminUser, id, problem);

    const { data: settings } = await db.from('app_settings').select('deposit_release_hours').eq('id', 1).single();
    await db.from('app_settings').update({ deposit_release_hours: 0 }).eq('id', 1);
    try {
      // --- No problem: the deposit is due back at once (0 hours), and the scheduled task returns it ---
      const calm = await billplzBooking(15, renterMail, renterUser);
      await returnCar(calm.id);
      const scheduled = await booking(calm.id);
      expect(scheduled).toMatchObject({ deposit_status: 'collected', deposit_hold: false });
      expect(Date.parse(scheduled.deposit_release_at as string)).toBeLessThanOrEqual(Date.now());
      await renter.goto(`/bookings/${calm.id}`);
      await expect(renter.getByTestId('deposit-release')).toContainText('RM500 akan dipulangkan kepada anda pada');

      expect((await tick()).deposits).toBeGreaterThanOrEqual(1);
      // A Billplz payment: the deposit waits in the refund queue for the admin's bank transfer.
      expect(await depositRefunds(calm.id)).toEqual([{ amount_sen: 50000, status: 'pending', idempotency_key: `deposit-release:${calm.id}` }]);
      expect((await booking(calm.id)).deposit_release_at).toBeNull();
      const { data: calmAudit } = await db.from('audit_log').select('action, actor_role').eq('booking_id', calm.id).in('action', ['refund.requested', 'deposit.released', 'deposit.release_scheduled']);
      expect(calmAudit).toEqual(
        expect.arrayContaining([
          { action: 'deposit.release_scheduled', actor_role: 'system' },
          { action: 'refund.requested', actor_role: 'system' },
          { action: 'deposit.released', actor_role: 'system' },
        ]),
      );
      await renter.goto(`/bookings/${calm.id}`);
      await expect(renter.getByTestId('refund-waiting')).toContainText('RM500');
      await expect(renter.getByTestId('deposit-release')).toHaveCount(0);
      // The next run finds nothing more to do for it: no second refund.
      await tick();
      expect(await depositRefunds(calm.id)).toHaveLength(1);

      // --- A problem at the return: the deposit is held, and the scheduled task leaves it alone ---
      const note = `Calar pada pintu belakang ${RUN}`;
      const dented = await billplzBooking(20, renterMail, renterUser);
      await returnCar(dented.id, note);
      expect(await booking(dented.id)).toMatchObject({ deposit_status: 'collected', deposit_hold: true, deposit_release_at: null });
      // The note is the hold's reason, kept in the admin-only audit log and not on the booking the renter reads.
      const { data: holdEntry } = await db.from('audit_log').select('metadata').eq('booking_id', dented.id).eq('action', 'deposit.held').single();
      expect(holdEntry!.metadata).toEqual({ by: 'return_problem', reason: note });
      await tick();
      expect(await depositRefunds(dented.id)).toEqual([]);

      // The renter is told it is held while the problem is checked, never the note itself.
      await renter.goto(`/bookings/${dented.id}`);
      await expect(renter.getByTestId('deposit-release')).toContainText('Ditahan sementara masalah');
      expect(await renter.content()).not.toContain(note);
      await setLanguage(renter, 'en');
      await expect(renter.getByTestId('deposit-release')).toContainText('Held while a problem');
      await expectNoHorizontalOverflow(renter, 'renter booking with a held deposit (en)');
      await setLanguage(renter, 'ms');

      // --- Admin: sees why, records a deduction, then releases what is left ---
      await admin.goto(`/admin/bookings/${dented.id}`);
      const deposit = admin.locator('#deposit');
      await expect(admin.getByTestId('deposit-release')).toContainText('Ditahan');
      await expect(admin.getByTestId('deposit-hold-reason')).toHaveText(note);
      await deposit.locator('summary', { hasText: 'Rekod transaksi deposit' }).click();
      await expect(deposit.getByLabel('Jenis').locator('option')).toHaveCount(1);
      await deposit.locator('#deposit-amount').fill('120');
      await deposit.locator('#deposit-reason').fill('Membaiki calar pintu belakang');
      await deposit.getByRole('button', { name: 'Semak dan rekod' }).click();
      await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
      await expect(admin.getByText('Direkodkan: RM120')).toBeVisible();
      await expectNoHorizontalOverflow(admin, 'admin booking with a held deposit (ms)');

      await admin.goto(`/admin/bookings/${dented.id}`);
      await admin.getByRole('button', { name: 'Pulangkan deposit sekarang' }).click();
      await expect(admin.getByRole('dialog')).toContainText('RM380');
      await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
      await expect(admin.getByText('menunggu dalam baris bayaran balik untuk pindahan bank')).toBeVisible();
      expect(await depositRefunds(dented.id)).toEqual([{ amount_sen: 38000, status: 'pending', idempotency_key: `deposit-release:${dented.id}` }]);
      expect(await booking(dented.id)).toMatchObject({ deposit_hold: false, deposit_release_at: null });
      const { data: dentedAudit } = await db.from('audit_log').select('action, actor_id').eq('booking_id', dented.id).in('action', ['deposit.held', 'deposit.hold_released', 'deposit.released']);
      expect(dentedAudit).toEqual(
        expect.arrayContaining([
          { action: 'deposit.held', actor_id: null },
          { action: 'deposit.hold_released', actor_id: adminUser },
          { action: 'deposit.released', actor_id: adminUser },
        ]),
      );
      // It is in the refund queue, for the deposit less the deduction.
      await admin.goto('/admin/refunds');
      await expect(admin.getByText(dented.reference).first()).toBeVisible();
      // Releasing again changes nothing: the same key, no second refund.
      await admin.goto(`/admin/bookings/${dented.id}`);
      await admin.getByRole('button', { name: 'Pulangkan deposit sekarang' }).click();
      await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
      await expect(admin.getByText('Tiada baki deposit untuk dipulangkan')).toBeVisible();
      expect(await depositRefunds(dented.id)).toHaveLength(1);
    } finally {
      await db.from('app_settings').update({ deposit_release_hours: settings?.deposit_release_hours ?? 48 }).eq('id', 1);
    }
  });

  test('a returned community booking shows in the host’s earnings, the admin records a payout, the host sees it paid', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`payout-renter-${tag}`);
    const adminMail = testEmail(`payout-admin-${tag}`);
    const hostMail = testEmail(`host-payout${tag}`);
    emails.push(renterMail, adminMail, hostMail);
    const HOST_ACCOUNT_NO = '5566778899';

    // A community host's car (RM200 a day, RM300 deposit) and the host's bank details.
    communityCar = await createCommunityCar(`payout${tag}`);
    const { data: car } = await db.from('vehicles').select('host_id').eq('id', communityCar.id).single();
    const hostId = car!.host_id as string;
    await db.from('hosts').update({ bank_name: 'Maybank', bank_account_name: 'Zainab Binti Ahmad', bank_account_no: HOST_ACCOUNT_NO }).eq('id', hostId);

    const { page: admin, id: adminUser } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminUser);
    const { page: host } = await newPage(browser, hostMail);

    // Community bookings open only for making the booking: rental RM400 for two days, commission 10% (RM40).
    const { data: before } = await db.from('app_settings').select('community_bookings_enabled').eq('id', 1).single();
    await db.from('app_settings').update({ community_bookings_enabled: true }).eq('id', 1);
    let booked: { id: string; reference: string };
    try {
      booked = await billplzBooking(24, renterMail, null, communityCar.id, 2);
    } finally {
      await db.from('app_settings').update({ community_bookings_enabled: before?.community_bookings_enabled ?? false }).eq('id', 1);
    }
    expect((await db.from('bookings').select('rental_total_sen, commission_sen, host_earnings_sen').eq('id', booked.id).single()).data).toEqual({
      rental_total_sen: 40000, commission_sen: 4000, host_earnings_sen: 36000,
    });

    // --- Host: the booking shows the rental, the commission and what the host earns; nothing is owed before the return ---
    await host.goto(`/host/bookings/${booked.id}`);
    await expect(host.getByTestId('host-booking-earnings')).toHaveText('RM360');
    await expect(host.locator('#booking')).toContainText('Komisen platform');
    await host.goto('/host');
    await host.getByRole('link', { name: 'Pendapatan', exact: true }).click();
    await expect(host).toHaveURL(/\/host\/earnings$/);
    await expect(host.getByTestId('earnings-balance')).toHaveText('RM0');

    // --- The car comes back: the return records the host's earning, once ---
    await confirmReturn(admin, adminUser, booked.id);
    const earnings = async () => (await db.from('host_ledger').select('kind, amount_sen, payout_id').eq('booking_id', booked.id)).data ?? [];
    expect(await earnings()).toEqual([{ kind: 'earning', amount_sen: 36000, payout_id: null }]);
    await admin.reload();
    await expect(admin.getByTestId('host-earning')).toContainText('RM360');
    await expect(admin.getByTestId('host-earning')).toContainText('Dalam lejar hos');

    await host.goto('/host/earnings');
    await expect(host.getByTestId('earnings-balance')).toHaveText('RM360');
    await expect(host.getByTestId('earnings-unpaid')).toContainText(booked.reference);
    await expect(host.getByTestId('earnings-unpaid')).toContainText('Pendapatan sewa');
    await expectNoHorizontalOverflow(host, 'host earnings (ms)');

    // --- Admin: the host is owed RM360, with the bank details here and nowhere else ---
    await admin.goto('/admin/payouts');
    const row = admin.getByTestId(`payable-${hostId}`);
    await expect(row.getByTestId('payable-balance')).toHaveText('RM360');
    await expect(row).toContainText('Zainab Binti Ahmad');
    await expect(row.getByTestId('host-bank-account-no')).toHaveText(HOST_ACCOUNT_NO);
    await expectNoHorizontalOverflow(admin, 'host payouts (ms)');
    for (const path of ['/admin', `/admin/bookings/${booked.id}`, '/admin/bookings', '/admin/refunds', '/admin/audit']) {
      await admin.goto(path);
      expect(await admin.content(), `${path} must not show the host's account number`).not.toContain(HOST_ACCOUNT_NO);
    }

    // --- Admin: records the transfer; it needs a reference ---
    await admin.goto('/admin/payouts');
    await expect(row.getByLabel('Rujukan pindahan bank')).toHaveAttribute('required', '');
    const transfer = `PAY-${RUN.toUpperCase()}-${tag.toUpperCase()}`;

    // While the page is open, RM1 more becomes owed: the RM360 shown is no longer the amount, so nothing is recorded.
    const adjusted = await db.rpc('record_host_ledger_entry', {
      p_host_id: hostId, p_booking_id: null, p_kind: 'adjustment', p_amount_sen: 100, p_note: 'Pelarasan ujian', p_idempotency_key: `e2e-${RUN}-${tag}-adj`, p_actor: adminUser,
    });
    expect(adjusted.data).toBe('recorded');
    await row.getByLabel('Rujukan pindahan bank').fill(transfer);
    await row.getByRole('button', { name: 'Rekod bayaran' }).click();
    await expect(admin.getByRole('dialog')).toContainText('RM360');
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(row.getByRole('alert')).toContainText('telah berubah sejak halaman dibuka');
    expect((await db.from('host_payouts').select('id').eq('host_id', hostId)).data).toEqual([]);
    expect(await earnings()).toEqual([{ kind: 'earning', amount_sen: 36000, payout_id: null }]);
    expect((await db.from('email_outbox').select('id').eq('template', 'host_payout_sent').eq('to_email', hostMail)).data).toEqual([]);

    // Reloaded, the page shows RM361 owed, and that is recorded. The entry is payable from the database's clock,
    // which can run a moment ahead of the app's, so the page may need another reload to count it.
    await expect(async () => {
      await admin.goto('/admin/payouts');
      await expect(row.getByTestId('payable-balance')).toHaveText('RM361', { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await row.getByLabel('Rujukan pindahan bank').fill(transfer);
    await row.getByRole('button', { name: 'Rekod bayaran' }).click();
    await expect(admin.getByRole('dialog')).toContainText('RM361');
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The paid host leaves the list of hosts owed (its form with it) once the page refreshes.
    await expect(admin.getByTestId(`payable-${hostId}`)).toHaveCount(0);

    const { data: payouts } = await db.from('host_payouts').select('id, amount_sen, reference, paid_by').eq('host_id', hostId);
    expect(payouts).toEqual([{ id: expect.any(String), amount_sen: 36100, reference: transfer, paid_by: adminUser }]);
    const payoutId = payouts![0].id as string;
    expect(await earnings()).toEqual([{ kind: 'earning', amount_sen: 36000, payout_id: payoutId }]);
    // The payout is under the past payouts, and the host is still not owed anything after a reload.
    await admin.goto('/admin/payouts');
    await expect(admin.getByTestId(`payable-${hostId}`)).toHaveCount(0);
    await expect(admin.getByTestId(`payout-${payoutId}`)).toContainText(transfer);
    await expect(admin.getByTestId(`payout-${payoutId}`)).toContainText('RM361');

    // The host is emailed once with the amount and the reference; the audit names them too; neither has the account number.
    const { data: mail } = await db.from('email_outbox').select('to_email, booking_id, data').eq('template', 'host_payout_sent').eq('to_email', hostMail);
    expect(mail).toEqual([{ to_email: hostMail, booking_id: null, data: { name: 'Zainab E2E', amount_sen: 36100, reference: transfer } }]);
    const { data: audited } = await db.from('audit_log').select('actor_id, metadata').eq('action', 'host_payout.recorded').eq('entity_id', payoutId);
    expect(audited).toEqual([{ actor_id: adminUser, metadata: { host_id: hostId, amount_sen: 36100, entries: 2, reference: transfer } }]);
    const everywhere = JSON.stringify([
      (await db.from('audit_log').select('*').or(`actor_id.eq.${adminUser},booking_id.eq.${booked.id},entity_id.eq.${payoutId}`)).data,
      (await db.from('email_outbox').select('*').or(`to_email.eq."${hostMail}",booking_id.eq.${booked.id}`)).data,
    ]);
    expect(everywhere).not.toContain(HOST_ACCOUNT_NO);

    // --- Host: nothing owed now, and the payout with its reference and what it paid ---
    await host.goto('/host/earnings');
    await expect(host.getByTestId('earnings-balance')).toHaveText('RM0');
    await expect(host.getByTestId('earnings-unpaid')).toHaveCount(0);
    const paid = host.getByTestId(`host-payout-${payoutId}`);
    await expect(paid).toContainText(transfer);
    await expect(paid).toContainText('RM361');
    await paid.locator('summary').click();
    await expect(paid).toContainText(booked.reference);
    await setLanguage(host, 'en');
    await expect(host.getByRole('heading', { name: 'Payments made to you' })).toBeVisible();
    await expectNoHorizontalOverflow(host, 'host earnings (en)');
    await setLanguage(host, 'ms');
  });

  test('the admin sets the money settings, and Today shows hosts waiting to be paid and the platform income', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const adminMail = testEmail(`income-admin-${tag}`);
    const guestMail = testEmail(`income-guest-${tag}`);
    emails.push(adminMail, guestMail);
    const { page: admin, id: adminUser } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminUser);
    const sen = (text: string | null) => Math.round(Number((text ?? '').replace(/[^\d.]/g, '')) * 100);
    const income = async () => {
      await admin.goto('/admin');
      return sen(await admin.getByTestId('platform-income').textContent());
    };

    // --- Settings: the three money settings are in the hosting form, with the range of each ---
    const { data: before } = await db.from('app_settings').select('renter_fee_pct, host_commission_pct, deposit_release_hours').eq('id', 1).single();
    try {
      await admin.goto('/admin/settings');
      const hosting = admin.locator('#hosting');
      await expect(hosting.locator('#hosting-renter_fee_pct')).toHaveAttribute('max', '30');
      await expect(hosting.locator('#hosting-host_commission_pct')).toHaveAttribute('max', '50');
      await expect(hosting.locator('#hosting-deposit_release_hours')).toHaveAttribute('max', '720');
      await expect(hosting).toContainText('hanya terpakai pada tempahan yang dibuat selepas ini');
      await hosting.locator('#hosting-renter_fee_pct').fill('7.5');
      await hosting.locator('#hosting-host_commission_pct').fill('12');
      await hosting.locator('#hosting-deposit_release_hours').fill('72');
      await hosting.getByRole('button', { name: 'Simpan tetapan hos' }).click();
      await expect(hosting.getByRole('status')).toContainText('Tetapan hos disimpan');
      const { data: saved } = await db.from('app_settings').select('renter_fee_pct, host_commission_pct, deposit_release_hours').eq('id', 1).single();
      expect(saved).toEqual({ renter_fee_pct: 7.5, host_commission_pct: 12, deposit_release_hours: 72 });
      const { data: audited } = await db.from('audit_log').select('metadata').eq('action', 'settings.updated').eq('actor_id', adminUser).order('created_at', { ascending: false }).limit(1);
      expect(audited?.[0]?.metadata).toMatchObject({ renter_fee_pct: { from: before!.renter_fee_pct, to: 7.5 }, host_commission_pct: { from: before!.host_commission_pct, to: 12 }, deposit_release_hours: { from: before!.deposit_release_hours, to: 72 } });
    } finally {
      await db.from('app_settings').update(before!).eq('id', 1);
    }

    // --- Today: the refunds section links to the queue, the payouts section to the payouts ---
    await admin.goto('/admin');
    await expect(admin.locator('#refunds').locator('a[href="/admin/refunds"]')).toBeVisible();
    await expect(admin.locator('#payouts').locator('a[href="/admin/payouts"]')).toBeVisible();
    await expect(admin.locator('#income-title')).toHaveText('Pendapatan platform bulan ini');

    // --- Platform income: a rental returned now adds its service fee and commission, and only that ---
    const start = await income();
    const returned = await billplzBooking(27, guestMail, null);
    await confirmReturn(admin, adminUser, returned.id);
    const { data: money } = await db.from('bookings').select('service_fee_sen, commission_sen').eq('id', returned.id).single();
    expect(money!.service_fee_sen).toBeGreaterThan(0);
    expect(await income()).toBe(start + money!.service_fee_sen + money!.commission_sen);
    await expectNoHorizontalOverflow(admin, 'admin today');
  });
});
