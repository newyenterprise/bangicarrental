import { expect, test, type Browser, type Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { RUN, businessSerenaId, expectNoHorizontalOverflow, serviceClient, setLanguage, signIn, testEmail } from './helpers';

/**
 * A refund of a Billplz payment is a bank transfer the admin makes. The admin asks for a deposit refund,
 * which waits; the renter is asked for bank details and adds them; the admin sees them in the refund queue,
 * records the transfer's reference, and the renter is told. Then a refund on a guest booking, which has no
 * account to hold bank details, can still be marked paid.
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

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }

  /** A booking of the business Serena on days `day`..`day + 1` of the test month, paid through Billplz. */
  async function billplzBooking(day: number, email: string, renter: string | null): Promise<{ id: string; reference: string }> {
    const start = new Date(Date.UTC(2034, month, day, 2)).toISOString();
    const end = new Date(Date.UTC(2034, month, day + 1, 2)).toISOString();
    const { data: hold, error } = await db.rpc('create_vehicle_hold', {
      p_vehicle_id: await businessSerenaId(), p_starts_at: start, p_ends_at: end,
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
    // Refunds, payments and the deposit ledger go with their booking; bank details go with the account.
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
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
});
