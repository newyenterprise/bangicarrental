import { expect, test, type Browser, type Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { RUN, createCommunityCar, expectNoHorizontalOverflow, klIso, klLocal, serviceClient, setLanguage, signIn, testEmail } from './helpers';

/**
 * Cancelling a booking under the car's rule. A renter cancels on their own: the page shows the car's rule and what
 * they would get back right now, they confirm, and the refunds are queued (the payment is Billplz, so each refund
 * waits for the admin's bank transfer). An admin cancels with a required choice, the car's rule or a full refund,
 * and sees the amounts before confirming. The admin's Today page lists a cancellation whose money is not settled.
 *
 * Bookings are of a community host's car (RM200 a day, RM300 deposit, the moderate rule), paid through the
 * database function the Billplz callback calls. All records use *@example.test and are removed afterwards.
 */
const rm = (sen: number) => `RM${Math.floor(sen / 100).toLocaleString('en-MY')}${sen % 100 ? '.' + String(sen % 100).padStart(2, '0') : ''}`;

type BookingRow = {
  status: string;
  rental_total_sen: number;
  service_fee_sen: number;
  deposit_sen: number;
  commission_pct: number;
  cancellation_outcome: { by: string; refundPct: number; hostEarningSen: number } | null;
  cancellation_settled_at: string | null;
  deposit_release_at: string | null;
};

test.describe('cancelling under the car’s rule', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  const bookingIds: string[] = [];
  const userIds: string[] = [];
  const emails: string[] = [];
  let car: Awaited<ReturnType<typeof createCommunityCar>> | null = null;

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }

  /** A paid booking of the community car from `startLocal` for one day. */
  async function paidBooking(startLocal: string, email: string, renter: string): Promise<{ id: string; reference: string }> {
    const start = new Date(klIso(startLocal));
    const end = new Date(start.getTime() + 86_400_000);
    const { data: before } = await db.from('app_settings').select('community_bookings_enabled').eq('id', 1).single();
    // Community bookings open only for making the booking.
    await db.from('app_settings').update({ community_bookings_enabled: true }).eq('id', 1);
    try {
      const { data: hold, error } = await db.rpc('create_vehicle_hold', {
        p_vehicle_id: car!.id, p_starts_at: start.toISOString(), p_ends_at: end.toISOString(),
        p_name: 'Aina Binti Ali', p_email: email, p_phone: '012-345 6789', p_locale: 'ms', p_renter_id: renter,
      });
      if (error) throw new Error(`Could not create the test booking: ${error.message}`);
      bookingIds.push(hold.booking_id);
      const bill = `bill_e2e_${RUN}_${hold.booking_id}`;
      const { error: paymentError } = await db.from('payments').insert({ booking_id: hold.booking_id, provider: 'billplz', checkout_session_id: bill, amount_sen: hold.quote.total_sen, status: 'open' });
      if (paymentError) throw new Error(`Could not create the test payment: ${paymentError.message}`);
      const paid = await db.rpc('record_payment_success', { p_booking_id: hold.booking_id, p_checkout_session_id: bill, p_payment_intent_id: bill, p_amount_sen: hold.quote.total_sen });
      expect(paid.data).toBe('paid');
      return { id: hold.booking_id, reference: hold.reference };
    } finally {
      await db.from('app_settings').update({ community_bookings_enabled: before?.community_bookings_enabled ?? false }).eq('id', 1);
    }
  }

  const row = async (id: string) =>
    (await db.from('bookings').select('status, rental_total_sen, service_fee_sen, deposit_sen, commission_pct, cancellation_outcome, cancellation_settled_at, deposit_release_at').eq('id', id).single()).data as BookingRow;
  const refunds = async (id: string) =>
    (await db.from('refunds').select('purpose, amount_sen, status, idempotency_key').eq('booking_id', id).order('purpose')).data ?? [];

  test.beforeAll(async ({}, testInfo) => {
    db = serviceClient();
    car = await createCommunityCar(`rules${testInfo.project.name}`);
    await db.from('vehicles').update({ cancellation_preset: 'moderate' }).eq('id', car.id);
  });

  test.afterAll(async () => {
    if (!db) return;
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    if (car) await car.remove();
    await db.from('email_outbox').delete().in('to_email', emails);
    for (const id of new Set(userIds)) await db.auth.admin.deleteUser(id);
  });

  test('a renter cancels a Moderate booking a week ahead and sees a full refund queued', async ({ browser, request }, testInfo) => {
    test.setTimeout(180_000);
    const mail = testEmail(`rules-week-${testInfo.project.name}`);
    emails.push(mail);
    const { page: renter, id: renterId } = await newPage(browser, mail);
    const booking = await paidBooking(klLocal(8, 10), mail, renterId);
    const before = await row(booking.id);
    const url = `/bookings/${booking.id}`;

    // --- The page: the car's rule, what comes back right now, line by line, and the total ---
    await renter.goto(url);
    const section = renter.getByTestId('cancel-section');
    await expect(section).toBeVisible();
    await expect(renter.getByTestId('cancel-rule')).toContainText('Bayaran balik penuh jika anda batalkan 3 hari atau lebih sebelum ambil.');
    await expect(renter.getByTestId('cancel-rule')).toContainText('Bayaran balik 50% jika anda batalkan lewat daripada itu.');
    await expect(renter.getByTestId('cancel-refund-rental')).toHaveText(rm(before.rental_total_sen));
    await expect(renter.getByTestId('cancel-refund-service-fee')).toHaveText(rm(before.service_fee_sen));
    await expect(renter.getByTestId('cancel-refund-deposit')).toHaveText(rm(before.deposit_sen));
    const total = before.rental_total_sen + before.service_fee_sen + before.deposit_sen;
    await expect(renter.getByTestId('cancel-refund-total')).toHaveText(rm(total));
    await expectNoHorizontalOverflow(renter, 'cancel section (ms)');
    await setLanguage(renter, 'en');
    await expect(renter.getByTestId('cancel-rule')).toContainText('Full refund if you cancel 3 days or more before pickup.');
    await expect(section.getByRole('heading', { name: 'Cancel booking' })).toBeVisible();
    await expectNoHorizontalOverflow(renter, 'cancel section (en)');
    await setLanguage(renter, 'ms');

    // --- The confirm step: nothing happens until the renter confirms; keeping the booking closes it ---
    await expect(renter.getByTestId('cancel-confirm-step')).toHaveCount(0);
    await renter.getByTestId('cancel-start').click();
    await expect(renter.getByTestId('cancel-confirm-step')).toContainText(rm(total));
    await expect(renter.getByTestId('cancel-confirm-step')).toContainText('Anda pasti?');
    await renter.getByRole('button', { name: 'Tidak, kekalkan tempahan' }).click();
    await expect(renter.getByTestId('cancel-confirm-step')).toHaveCount(0);
    expect((await row(booking.id)).status).toBe('confirmed');
    await renter.getByTestId('cancel-start').click();
    await renter.getByTestId('cancel-confirm').click();

    // --- The booking is cancelled and the full refund queued: the rental and the service fee now, the deposit through its release ---
    await expect(renter).toHaveURL(/\?cancelled=1/);
    await expect(renter.getByTestId('cancelled-notice')).toBeVisible();
    await expect(renter.getByTestId('cancel-section')).toHaveCount(0);
    const cancelled = await row(booking.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancellation_outcome).toMatchObject({ by: 'renter', refundPct: 100, hostEarningSen: 0 });
    expect(cancelled.cancellation_settled_at).not.toBeNull();
    expect(cancelled.deposit_release_at).not.toBeNull();
    expect(await refunds(booking.id)).toEqual([
      { purpose: 'rental', amount_sen: before.rental_total_sen, status: 'pending', idempotency_key: `cancel:${booking.id}:rental` },
      { purpose: 'service_fee', amount_sen: before.service_fee_sen, status: 'pending', idempotency_key: `cancel:${booking.id}:service_fee` },
    ]);
    const tick = await request.post('/api/cron/tick', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
    expect(tick.status()).toBe(200);
    expect((await refunds(booking.id)).map((r) => [r.purpose, r.amount_sen, r.status])).toEqual([
      ['deposit', before.deposit_sen, 'pending'],
      ['rental', before.rental_total_sen, 'pending'],
      ['service_fee', before.service_fee_sen, 'pending'],
    ]);

    // The renter sees each refund waiting for a bank transfer, with a link to add bank details.
    await renter.goto(url);
    await expect(renter.getByTestId('refund-waiting')).toHaveCount(3);
    await expect(renter.getByTestId('refund-add-bank').first()).toBeVisible();
    await expect(renter.locator('main')).toContainText(`Bayaran balik ${rm(before.rental_total_sen)} sedang menunggu pemindahan bank`);
    await expectNoHorizontalOverflow(renter, 'cancelled booking (ms)');

    // The renter is told what goes back and how; the host is told the renter cancelled, with nothing earned.
    const { data: mails } = await db.from('email_outbox').select('to_email, template, data').eq('booking_id', booking.id).in('template', ['booking_cancelled', 'host_booking_cancelled']);
    expect(mails).toHaveLength(2);
    expect(mails!.find((m) => m.template === 'booking_cancelled')).toMatchObject({
      to_email: mail,
      data: { by: 'renter', method: 'transfer', refund: { rental_sen: before.rental_total_sen, service_fee_sen: before.service_fee_sen, deposit_sen: before.deposit_sen, total_sen: total } },
    });
    expect(mails!.find((m) => m.template === 'host_booking_cancelled')?.data).toMatchObject({ by: 'renter', host_earning_sen: 0, host_penalty_sen: 0 });

    // A full refund leaves the host nothing to earn.
    expect((await db.from('host_ledger').select('kind').eq('booking_id', booking.id)).data).toEqual([]);
    await setLanguage(renter, 'en');
    await expectNoHorizontalOverflow(renter, 'cancelled booking (en)');
    await setLanguage(renter, 'ms');
  });

  test('a renter cancels the day before and the host earns half less commission', async ({ browser }, testInfo) => {
    test.setTimeout(180_000);
    const mail = testEmail(`rules-day-${testInfo.project.name}`);
    emails.push(mail);
    const { page: renter, id: renterId } = await newPage(browser, mail);
    const booking = await paidBooking(klLocal(1, 14), mail, renterId);
    const before = await row(booking.id);
    const url = `/bookings/${booking.id}`;

    // --- Under 72 hours: half the rental and the deposit; the service fee stays, and the page says so ---
    const half = Math.round(before.rental_total_sen / 2);
    await renter.goto(url);
    await expect(renter.getByTestId('cancel-refund-rental')).toHaveText(rm(half));
    await expect(renter.getByTestId('cancel-refund-service-fee')).toHaveCount(0);
    await expect(renter.getByTestId('cancel-refund-deposit')).toHaveText(rm(before.deposit_sen));
    await expect(renter.getByTestId('cancel-refund-total')).toHaveText(rm(half + before.deposit_sen));
    await expect(renter.getByTestId('cancel-section')).toContainText('Caj perkhidmatan hanya dipulangkan bersama bayaran balik penuh.');
    await renter.getByTestId('cancel-start').click();
    await renter.getByLabel('Sebab').fill('Rancangan berubah');
    await renter.getByTestId('cancel-confirm').click();
    await expect(renter).toHaveURL(/\?cancelled=1/);

    // --- The books: half the rental refunded, the other half kept; the host earns that less commission ---
    const cancelled = await row(booking.id);
    const kept = before.rental_total_sen - half;
    const commission = Math.round((kept * Number(before.commission_pct)) / 100);
    expect(cancelled.cancellation_outcome).toMatchObject({ by: 'renter', refundPct: 50, hostEarningSen: kept - commission });
    expect(cancelled.cancellation_settled_at).not.toBeNull();
    expect(await refunds(booking.id)).toEqual([{ purpose: 'rental', amount_sen: half, status: 'pending', idempotency_key: `cancel:${booking.id}:rental` }]);
    expect((await db.from('host_ledger').select('kind, amount_sen, payout_id').eq('booking_id', booking.id)).data).toEqual([{ kind: 'earning', amount_sen: kept - commission, payout_id: null }]);
    expect((await db.from('bookings').select('cancellation_reason').eq('id', booking.id).single()).data?.cancellation_reason).toBe('Rancangan berubah');

    // The renter's own reason is not shown as a note from the owner; the host is told what they earn.
    const { data: mails } = await db.from('email_outbox').select('template, data').eq('booking_id', booking.id).in('template', ['booking_cancelled', 'host_booking_cancelled']);
    expect(mails!.find((m) => m.template === 'booking_cancelled')?.data).toMatchObject({ refund: { rental_sen: half, service_fee_sen: 0, deposit_sen: before.deposit_sen } });
    expect(mails!.find((m) => m.template === 'host_booking_cancelled')?.data).toMatchObject({ by: 'renter', host_earning_sen: kept - commission, host_penalty_sen: 0 });

    // --- The renter cannot cancel what is not theirs or what has been cancelled: the section is gone ---
    await renter.goto(url);
    await expect(renter.getByTestId('cancel-section')).toHaveCount(0);
    const stranger = await newPage(browser, testEmail(`rules-stranger-${testInfo.project.name}`));
    emails.push(testEmail(`rules-stranger-${testInfo.project.name}`));
    const response = await stranger.page.goto(url);
    expect(response?.status()).toBe(404);
  });

  test('an admin must choose how to cancel, sees the amounts first, and the Today page lists a cancellation not settled', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-admin-renter-${tag}`);
    const adminMail = testEmail(`rules-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { id: renterId } = await newPage(browser, renterMail);
    const { page: admin, id: adminId } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    const booking = await paidBooking(klLocal(1, 16), renterMail, renterId);
    const before = await row(booking.id);
    const half = Math.round(before.rental_total_sen / 2);
    const form = admin.locator('form').filter({ has: admin.locator('#cancel-choice') });
    const sendCancellation = async (reason: string) => {
      await admin.goto(`/admin/bookings/${booking.id}`);
      await admin.locator('#rental summary', { hasText: 'Batalkan tempahan' }).click();
      await form.locator('#cancel-reason').fill(reason);
    };

    // --- The rule is shown, and each choice shows what it would refund ---
    await sendCancellation('Kereta di bengkel');
    await expect(admin.getByTestId('admin-cancel-rule')).toContainText('Bayaran balik penuh jika anda batalkan 3 hari atau lebih sebelum ambil.');
    const byRule = form.locator('#cancel-choice option[value="admin_policy"]');
    const byFull = form.locator('#cancel-choice option[value="admin_full"]');
    await expect(byRule).toContainText('Ikut peraturan kereta (50%)');
    await expect(byRule).toContainText(`sewa ${rm(half)}, caj perkhidmatan RM0, deposit ${rm(before.deposit_sen)} = ${rm(half + before.deposit_sen)}`);
    await expect(byFull).toContainText('Bayaran balik penuh');
    await expect(byFull).toContainText(`= ${rm(before.rental_total_sen + before.service_fee_sen + before.deposit_sen)}`);

    // --- No choice, no cancellation: the browser asks for one ---
    await expect(form.locator('#cancel-choice')).toHaveAttribute('required', '');
    await form.getByRole('button', { name: 'Batalkan tempahan' }).click();
    await expect(admin.getByRole('dialog')).toBeHidden();
    expect((await row(booking.id)).status).toBe('confirmed');

    // --- A full refund: the dialog repeats the choice with its amounts before anything happens ---
    await form.locator('#cancel-choice').selectOption('admin_full');
    await form.getByRole('button', { name: 'Batalkan tempahan' }).click();
    await expect(admin.getByRole('dialog')).toContainText('Bayaran balik penuh');
    await expect(admin.getByRole('dialog')).toContainText(rm(before.rental_total_sen + before.service_fee_sen + before.deposit_sen));
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The form goes with the cancellation; the page says who cancelled, the rental refund and that the money is settled.
    await expect(admin.getByTestId('cancellation-settlement')).toContainText('Admin (bayaran balik penuh) · bayaran balik sewa 100% · Wang telah diselesaikan');

    const cancelled = await row(booking.id);
    expect(cancelled.cancellation_outcome).toMatchObject({ by: 'admin_full', refundPct: 100, hostEarningSen: 0 });
    expect(cancelled.cancellation_settled_at).not.toBeNull();
    expect((await refunds(booking.id)).map((r) => [r.purpose, r.amount_sen])).toEqual([
      ['rental', before.rental_total_sen],
      ['service_fee', before.service_fee_sen],
    ]);
    expect(cancelled.deposit_release_at).not.toBeNull();
    await expectNoHorizontalOverflow(admin, 'admin cancel (ms)');

    // --- Today: a cancellation whose money is not settled (after ten minutes) is listed, with a link and a count ---
    await admin.goto('/admin');
    await expect(admin.locator('#unsettled-cancellations').locator(`a[href^="/admin/bookings/${booking.id}"]`)).toHaveCount(0);
    await db.from('bookings').update({ cancellation_settled_at: null, cancelled_at: new Date(Date.now() - 11 * 60_000).toISOString() }).eq('id', booking.id);
    await admin.goto('/admin');
    const unsettled = admin.locator('#unsettled-cancellations');
    await expect(unsettled.locator(`a[href^="/admin/bookings/${booking.id}"]`)).toContainText(booking.reference);
    await expect(unsettled.getByRole('heading').first()).toContainText(/Pembatalan belum selesai \([1-9]\d*\)/);
    await setLanguage(admin, 'en');
    await expect(unsettled.getByRole('heading').first()).toContainText(/Cancellations not settled \([1-9]\d*\)/);
    await expectNoHorizontalOverflow(admin, 'admin today with an unsettled cancellation (en)');
    await setLanguage(admin, 'ms');
    // Cancelled less than ten minutes ago, it is not listed yet.
    await db.from('bookings').update({ cancelled_at: new Date(Date.now() - 2 * 60_000).toISOString() }).eq('id', booking.id);
    await admin.goto('/admin');
    await expect(unsettled.locator(`a[href^="/admin/bookings/${booking.id}"]`)).toHaveCount(0);
  });

  test('an old cancellation request is approved with the same choice, here the car’s rule', async ({ browser }, testInfo) => {
    test.setTimeout(180_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-old-renter-${tag}`);
    const adminMail = testEmail(`rules-old-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { id: renterId } = await newPage(browser, renterMail);
    const { page: admin, id: adminId } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    const booking = await paidBooking(klLocal(1, 18), renterMail, renterId);
    const before = await row(booking.id);
    const half = Math.round(before.rental_total_sen / 2);
    // A request made before renters could cancel on their own.
    const { data: request, error } = await db.from('booking_requests').insert({ booking_id: booking.id, kind: 'cancellation', message: 'Tak jadi pergi', created_by: renterId }).select('id').single();
    expect(error).toBeNull();

    await admin.goto(`/admin/bookings/${booking.id}`);
    const decision = admin.locator(`form`).filter({ has: admin.locator(`#request-${request!.id}-choice`) });
    await decision.locator('#request-' + request!.id + '-decision').selectOption('approved');
    await decision.getByRole('button', { name: 'Hantar keputusan' }).click();
    // No choice: the server refuses and nothing is cancelled.
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(decision.getByRole('alert')).toContainText('Pilih cara membatalkan');
    expect((await row(booking.id)).status).toBe('confirmed');

    await decision.locator('#request-' + request!.id + '-choice').selectOption('admin_policy');
    await decision.getByRole('button', { name: 'Hantar keputusan' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(admin.getByTestId('cancellation-settlement')).toContainText('Admin (ikut peraturan kereta) · bayaran balik sewa 50% · Wang telah diselesaikan');
    expect((await row(booking.id)).cancellation_outcome).toMatchObject({ by: 'admin_policy', refundPct: 50 });
    expect(await refunds(booking.id)).toEqual([{ purpose: 'rental', amount_sen: half, status: 'pending', idempotency_key: `cancel:${booking.id}:rental` }]);
    expect((await db.from('booking_requests').select('status').eq('id', request!.id).single()).data?.status).toBe('approved');
  });
});
