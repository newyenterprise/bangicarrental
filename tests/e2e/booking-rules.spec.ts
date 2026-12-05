import { expect, test, type Browser, type Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { RUN, createCommunityCar, expectNoHorizontalOverflow, klIso, klLocal, serviceClient, setLanguage, signIn, testEmail } from './helpers';

/**
 * Cancelling a booking under the car's rule. A renter cancels on their own: the page shows the car's rule and what
 * they would get back right now, they confirm, and the refunds are queued (the payment is Billplz, so each refund
 * waits for the admin's bank transfer). An admin cancels with a required choice, the car's rule or a full refund,
 * and sees the amounts before confirming. The admin's Today page lists a cancellation whose money is not settled, and
 * the admin releases the hold of a booking stuck pending payment.
 * A host cancels a booking on their own car: the renter is refunded in full, the host pays the penalty, and a third
 * cancellation within the window flags the host on the admin's Today page and host page. A host cannot mark a renter a
 * no-show until the wait after the pickup time has passed, then does and earns under the last tier of the rule; the
 * admin settles a handover the host refused, as a no-show at once or with a full refund.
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
  cancellation_outcome: { by: string; refundPct: number; hostEarningSen: number; hostPenaltySen: number } | null;
  cancellation_settled_at: string | null;
  deposit_release_at: string | null;
};

test.describe('cancelling under the car’s rule', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  const bookingIds: string[] = [];
  const hostIds: string[] = [];
  const userIds: string[] = [];
  const emails: string[] = [];
  let car: Awaited<ReturnType<typeof createCommunityCar>> | null = null;
  /** A second car, for the tests that move a booking's pickup time into the past without touching the first car's calendar. */
  let noShowCar: Awaited<ReturnType<typeof createCommunityCar>> | null = null;

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }

  /** A paid booking of the community car from `startLocal` for one day. */
  async function paidBooking(startLocal: string, email: string, renter: string, vehicleId?: string): Promise<{ id: string; reference: string }> {
    const start = new Date(klIso(startLocal));
    const end = new Date(start.getTime() + 86_400_000);
    const { data: before } = await db.from('app_settings').select('community_bookings_enabled').eq('id', 1).single();
    // Community bookings open only for making the booking.
    await db.from('app_settings').update({ community_bookings_enabled: true }).eq('id', 1);
    try {
      const { data: hold, error } = await db.rpc('create_vehicle_hold', {
        p_vehicle_id: vehicleId ?? car!.id, p_starts_at: start.toISOString(), p_ends_at: end.toISOString(),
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
    noShowCar = await createCommunityCar(`ns${testInfo.project.name}`);
    await db.from('vehicles').update({ cancellation_preset: 'moderate' }).eq('id', noShowCar.id);
  });

  test.afterAll(async () => {
    if (!db) return;
    // A booking keeps its handover notes, so they go first.
    if (bookingIds.length) await db.from('handover_notes').delete().in('booking_id', bookingIds);
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    if (car) await car.remove();
    if (noShowCar) await noShowCar.remove();
    await db.from('email_outbox').delete().in('to_email', emails);
    for (const hostId of hostIds) await db.from('email_outbox').delete().like('dedupe_key', `admin_host_cancellations:${hostId}:%`);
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

    // --- A booking stuck pending payment (its payment needs attention) keeps the car until the admin releases its hold ---
    const holdStart = new Date(klIso(klLocal(60, 10)));
    const holdEnd = new Date(holdStart.getTime() + 86_400_000);
    const { data: settingsBefore } = await db.from('app_settings').select('community_bookings_enabled').eq('id', 1).single();
    await db.from('app_settings').update({ community_bookings_enabled: true }).eq('id', 1);
    const { data: stuck, error: holdError } = await db.rpc('create_vehicle_hold', {
      p_vehicle_id: car!.id, p_starts_at: holdStart.toISOString(), p_ends_at: holdEnd.toISOString(),
      p_name: 'Aina Binti Ali', p_email: renterMail, p_phone: '012-345 6789', p_locale: 'ms', p_renter_id: renterId,
    });
    await db.from('app_settings').update({ community_bookings_enabled: settingsBefore?.community_bookings_enabled ?? false }).eq('id', 1);
    if (holdError) throw new Error(`Could not create the test hold: ${holdError.message}`);
    bookingIds.push(stuck.booking_id);
    // Its checkout time ran out a while ago; the payment that came in did not match.
    await db.from('bookings').update({ payment_status: 'needs_attention', attention_reason: 'amount_mismatch', hold_expires_at: new Date(Date.now() - 60 * 60_000).toISOString() }).eq('id', stuck.booking_id);
    const free = async () => (await db.rpc('vehicle_is_available', { p_vehicle_id: car!.id, p_starts_at: holdStart.toISOString(), p_ends_at: holdEnd.toISOString() })).data as boolean;
    expect(await free()).toBe(false);
    await admin.goto(`/admin/bookings/${stuck.booking_id}`);
    await admin.locator('#rental summary', { hasText: 'Lepaskan tempahan sementara' }).click();
    await expect(admin.getByTestId('release-hold-note')).toContainText('Tiada wang dipindahkan');
    await admin.locator('#rental').getByRole('button', { name: 'Lepaskan tempahan sementara' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The booking is expired now, so the page no longer offers the release.
    await expect(admin.locator('#rental summary', { hasText: 'Lepaskan tempahan sementara' })).toHaveCount(0);
    const released = (await db.from('bookings').select('status, payment_status').eq('id', stuck.booking_id).single()).data;
    expect(released).toEqual({ status: 'expired', payment_status: 'needs_attention' });
    expect(await free()).toBe(true);
    expect((await db.from('audit_log').select('actor_id').eq('booking_id', stuck.booking_id).eq('action', 'booking.hold_released_by_admin')).data).toEqual([{ actor_id: adminId }]);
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
  test('a host approves a date change of the same length and the calendar moves', async ({ browser }, testInfo) => {
    test.setTimeout(300_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-move-renter-${tag}`);
    emails.push(renterMail);
    const { page: renter, id: renterId } = await newPage(browser, renterMail);
    const { page: host } = await newPage(browser, testEmail(`host-rules${tag}`));
    const booking = await paidBooking(klLocal(30, 10), renterMail, renterId);
    const before = await db.from('bookings').select('starts_at, ends_at, days, rental_total_sen, total_sen, details_version').eq('id', booking.id).single();
    const free = async (fromLocal: string, toLocal: string) =>
      (await db.rpc('vehicle_is_available', { p_vehicle_id: car!.id, p_starts_at: klIso(fromLocal), p_ends_at: klIso(toLocal) })).data as boolean;
    const requests = async () =>
      (await db.from('booking_requests').select('id, status, admin_response, decided_by').eq('booking_id', booking.id).eq('kind', 'date_change').order('created_at')).data ?? [];
    const outcomes = async () =>
      (await db.from('email_outbox').select('to_email, data').eq('booking_id', booking.id).eq('template', 'request_outcome').order('created_at')).data ?? [];
    // The renter's form, opened only when it is shut (the page keeps it open when the language changes).
    const form = renter.getByTestId('date-change-form');
    const openForm = async () => {
      if (!(await form.evaluate((el) => (el as HTMLDetailsElement).open))) await form.locator('summary').click();
    };

    // --- The renter asks for a period of another length: the server refuses and nothing is stored ---
    await renter.goto(`/bookings/${booking.id}`);
    await openForm();
    await expect(form).toContainText('bilangan hari yang sama');
    await form.locator('input[name="from"]').fill(klLocal(35, 10));
    await form.locator('input[name="to"]').fill(klLocal(37, 10));
    await form.getByRole('button', { name: 'Hantar permintaan' }).click();
    await expect(form.getByRole('alert')).toHaveText('Tukar tarikh hanya untuk bilangan hari yang sama. Untuk tempoh lain, batalkan dan tempah semula.');
    expect(await requests()).toEqual([]);
    await setLanguage(renter, 'en');
    await openForm();
    await form.getByRole('button', { name: 'Send request' }).click();
    await expect(form.getByRole('alert')).toHaveText('Dates can only be changed to the same number of days. For a different length, cancel and book again.');
    await setLanguage(renter, 'ms');

    // --- The same number of days is sent to the host, who is emailed with the old and the new dates; the admin is not ---
    await openForm();
    await form.locator('input[name="from"]').fill(klLocal(35, 10));
    await form.locator('input[name="to"]').fill(klLocal(36, 10));
    await form.locator('textarea[name="message"]').fill('Penerbangan saya ditunda.');
    await form.getByRole('button', { name: 'Hantar permintaan' }).click();
    // The page is drawn again with the request waiting, and no second form while it waits.
    await expect(renter.getByTestId('request-pending')).toContainText('Penerbangan saya ditunda.');
    await expect(form).toHaveCount(0);
    expect((await requests()).map((r) => r.status)).toEqual(['pending']);
    const { data: sent } = await db.from('email_outbox').select('template, to_email, data').eq('booking_id', booking.id).in('template', ['host_date_change_requested', 'admin_request_received']);
    expect(sent).toHaveLength(1);
    expect(sent![0]).toMatchObject({ template: 'host_date_change_requested', to_email: 'host' });
    expect(sent![0].data).toMatchObject({ old_starts_at: before.data!.starts_at, new_starts_at: new Date(klIso(klLocal(35, 10))).toISOString(), new_ends_at: new Date(klIso(klLocal(36, 10))).toISOString() });

    // --- The host sees both periods, is told how long a reason may be before writing it, and a reason that is too short is refused ---
    await host.goto(`/host/bookings/${booking.id}`);
    const panel = host.getByTestId('host-date-change');
    await expect(panel).toBeVisible();
    await expect(host.getByTestId('host-date-change-current')).toContainText(/\d{4}/);
    await expect(host.getByTestId('host-date-change-requested')).toContainText(/\d{4}/);
    await expect(panel).toContainText('Penerbangan saya ditunda.');
    await expect(panel).toContainText('Sekurang-kurangnya 10 dan paling banyak 500 aksara');
    await expect(host.getByTestId('host-date-change-blocker')).toHaveCount(0);
    await expectNoHorizontalOverflow(host, 'host date change (ms)');
    await host.locator('#host-date-change-declined-reason').fill('Tak boleh');
    await panel.getByRole('button', { name: 'Tolak tukar tarikh' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(panel.getByRole('alert')).toContainText('sekurang-kurangnya 10 dan paling banyak 500 aksara');
    expect((await requests())[0].status).toBe('pending');
    await setLanguage(host, 'en');
    await expect(panel).toContainText('At least 10 and at most 500 characters');
    await expectNoHorizontalOverflow(host, 'host date change (en)');
    await setLanguage(host, 'ms');

    const adminMails = async () => (await db.from('email_outbox').select('id').eq('booking_id', booking.id).eq('to_email', 'admin')).data?.length ?? 0;
    const adminMailsBefore = await adminMails();

    // --- The host approves: the booking moves, the old dates are free, the new ones are held, the price is the same ---
    await panel.getByRole('button', { name: 'Luluskan tukar tarikh' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(panel).toHaveCount(0);
    const after = await db.from('bookings').select('starts_at, ends_at, days, rental_total_sen, total_sen, details_version').eq('id', booking.id).single();
    expect(new Date(after.data!.starts_at).toISOString()).toBe(new Date(klIso(klLocal(35, 10))).toISOString());
    expect(new Date(after.data!.ends_at).toISOString()).toBe(new Date(klIso(klLocal(36, 10))).toISOString());
    expect(after.data).toMatchObject({ days: before.data!.days, rental_total_sen: before.data!.rental_total_sen, total_sen: before.data!.total_sen });
    expect(after.data!.details_version).toBeGreaterThan(before.data!.details_version);
    expect(await free(klLocal(30, 10), klLocal(31, 10))).toBe(true);
    expect(await free(klLocal(35, 10), klLocal(36, 10))).toBe(false);
    const [approved] = await requests();
    expect(approved).toMatchObject({ status: 'approved', admin_response: null });
    const { data: vehicleHost } = await db.from('vehicles').select('hosts(user_id)').eq('id', car!.id).single();
    expect(approved.decided_by).toBe((vehicleHost as unknown as { hosts: { user_id: string } }).hosts.user_id);
    const { data: audits } = await db.from('audit_log').select('metadata').eq('booking_id', booking.id).eq('action', 'request.approved');
    expect(audits).toHaveLength(1);
    expect(audits![0].metadata).toMatchObject({ kind: 'date_change', decided_by: 'host' });
    // The renter is told; the admin is not emailed for a host's decision.
    expect(await outcomes()).toEqual([{ to_email: renterMail, data: { kind: 'date_change', status: 'approved', response: '' } }]);
    expect(await adminMails()).toBe(adminMailsBefore);
    await renter.goto(`/bookings/${booking.id}`);
    await expect(renter.getByTestId('request-approved')).toContainText('Diluluskan');
    await host.goto(`/host/bookings/${booking.id}`);
    await expect(host.getByTestId('host-date-change')).toHaveCount(0);
    await expect(host.locator('#booking')).toContainText(rm(before.data!.rental_total_sen));

    // --- A request for dates the car is busy on cannot be approved; the host declines it with a reason the renter is sent ---
    const busyFrom = klLocal(45, 10);
    const busyTo = klLocal(46, 10);
    const { error: blockError } = await db.from('occupancy').insert({ vehicle_id: car!.id, period: `[${klIso(busyFrom)},${klIso(busyTo)})`, kind: 'block', reason: 'personal' });
    expect(blockError).toBeNull();
    await db.from('booking_requests').insert({ booking_id: booking.id, kind: 'date_change', requested_starts_at: klIso(busyFrom), requested_ends_at: klIso(busyTo), message: '', created_by: renterId });
    await host.goto(`/host/bookings/${booking.id}`);
    await host.getByTestId('host-date-change').getByRole('button', { name: 'Luluskan tukar tarikh' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host.getByTestId('host-date-change').getByRole('alert')).toContainText('Kereta tidak kosong pada tarikh yang diminta');
    expect((await requests()).at(-1)!.status).toBe('pending');
    expect(await free(klLocal(35, 10), klLocal(36, 10))).toBe(false);
    const reason = 'Kereta tidak kosong pada tarikh itu, maaf.';
    await host.locator('#host-date-change-declined-reason').fill(reason);
    await host.getByTestId('host-date-change').getByRole('button', { name: 'Tolak tukar tarikh' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host.getByTestId('host-date-change')).toHaveCount(0);
    expect((await requests()).at(-1)).toMatchObject({ status: 'declined', admin_response: reason });
    expect((await outcomes()).at(-1)).toEqual({ to_email: renterMail, data: { kind: 'date_change', status: 'declined', response: reason } });
    await renter.goto(`/bookings/${booking.id}`);
    await expect(renter.getByTestId('request-declined')).toContainText(reason);
    await db.from('occupancy').delete().eq('vehicle_id', car!.id).eq('kind', 'block');

    // --- Dates that have already passed can no longer be approved: the page says so and only the decline is left ---
    const { data: stale } = await db.from('booking_requests').insert({ booking_id: booking.id, kind: 'date_change', requested_starts_at: klIso(klLocal(-3, 10)), requested_ends_at: klIso(klLocal(-2, 10)), message: '', created_by: renterId }).select('id').single();
    await host.goto(`/host/bookings/${booking.id}`);
    await expect(host.getByTestId('host-date-change-blocker')).toContainText('sudah berlalu');
    await expect(host.getByTestId('host-date-change').getByRole('button', { name: 'Luluskan tukar tarikh' })).toBeDisabled();
    await setLanguage(host, 'en');
    await expect(host.getByTestId('host-date-change-blocker')).toContainText('have passed');
    await expectNoHorizontalOverflow(host, 'host date change blocked (en)');
    expect((await requests()).at(-1)).toMatchObject({ id: stale!.id, status: 'pending' });
  });

  test('an admin can still approve an old date-change request of another length, which the host cannot', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-oldmove-renter-${tag}`);
    const adminMail = testEmail(`rules-oldmove-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { id: renterId } = await newPage(browser, renterMail);
    const { page: admin, id: adminId } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    const { page: host } = await newPage(browser, testEmail(`host-rules${tag}`));
    const booking = await paidBooking(klLocal(50, 10), renterMail, renterId);
    // A request made before renters were held to the same number of days: two days for a one-day booking.
    const { data: request } = await db.from('booking_requests').insert({ booking_id: booking.id, kind: 'date_change', requested_starts_at: klIso(klLocal(55, 10)), requested_ends_at: klIso(klLocal(57, 10)), message: '', created_by: renterId }).select('id').single();

    // --- The host is refused: the length is checked again when the host decides, and nothing moves ---
    await host.goto(`/host/bookings/${booking.id}`);
    await expect(host.getByTestId('host-date-change-blocker')).toContainText('bilangan hari yang sama');
    await expect(host.getByTestId('host-date-change').getByRole('button', { name: 'Luluskan tukar tarikh' })).toBeDisabled();
    expect((await db.from('bookings').select('days').eq('id', booking.id).single()).data?.days).toBe(1);

    // --- The admin's old action moves it, with the same conflict check and agreement as the host's ---
    await admin.goto(`/admin/bookings/${booking.id}`);
    const decision = admin.locator('form').filter({ has: admin.locator(`#request-${request!.id}-decision`) });
    await decision.locator(`#request-${request!.id}-decision`).selectOption('approved');
    await decision.getByRole('button', { name: 'Hantar keputusan' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    // The page is drawn again without the decision form once the request is decided.
    await expect(admin.locator(`#request-${request!.id}-decision`)).toHaveCount(0);
    const moved = (await db.from('bookings').select('starts_at, ends_at, days').eq('id', booking.id).single()).data!;
    expect(new Date(moved.starts_at).toISOString()).toBe(new Date(klIso(klLocal(55, 10))).toISOString());
    expect(moved.days).toBe(2);
    expect((await db.from('booking_requests').select('status, decided_by').eq('id', request!.id).single()).data).toEqual({ status: 'approved', decided_by: adminId });
  });

  test('a host cancels, the renter is refunded in full, the host’s balance drops by RM50, and a third cancellation flags the host', async ({ browser }, testInfo) => {
    test.setTimeout(300_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-host-renter-${tag}`);
    const adminMail = testEmail(`rules-host-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { id: renterId } = await newPage(browser, renterMail);
    const { page: admin, id: adminId } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    const { page: host } = await newPage(browser, testEmail(`host-rules${tag}`));
    const { data: carRow } = await db.from('vehicles').select('host_id').eq('id', car!.id).single();
    const hostId = carRow!.host_id as string;
    hostIds.push(hostId);
    const { data: settings } = await db.from('app_settings').select('host_cancel_penalty_sen, host_cancel_flag_count, host_cancel_flag_days').eq('id', 1).single();
    expect(settings).toEqual({ host_cancel_penalty_sen: 5000, host_cancel_flag_count: 3, host_cancel_flag_days: 90 });
    const balance = async () => (await db.rpc('host_balance', { p_host_id: hostId })).data as number;
    const flagMails = async () => (await db.from('email_outbox').select('to_email, data').eq('template', 'admin_host_cancellations').like('dedupe_key', `admin_host_cancellations:${hostId}:%`)).data ?? [];

    // --- Two earlier cancellations by this host: the third will reach the flag ---
    const earlier: { id: string; reference: string }[] = [];
    for (const [days, hour] of [[12, 10], [13, 10]]) {
      const old = await paidBooking(klLocal(days, hour), renterMail, renterId);
      const { rental_total_sen: rental } = await row(old.id);
      const { data: marked, error } = await db.rpc('mark_booking_cancelled', {
        p_booking_id: old.id, p_by: 'host', p_reason: `Kereta rosak ${days}`, p_actor: null,
        p_outcome: { by: 'host', refundPct: 100, rentalRefundSen: rental, serviceFeeRefundSen: 0, depositRefundSen: 0, keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0 },
      });
      expect(error).toBeNull();
      expect(marked).toBe(true);
      // Their money is not the point here: left unsettled they would only add noise for the scheduled task.
      await db.from('bookings').update({ cancellation_settled_at: new Date().toISOString() }).eq('id', old.id);
      earlier.push(old);
    }
    expect(await flagMails()).toHaveLength(0);

    const booking = await paidBooking(klLocal(15, 10), renterMail, renterId);
    const before = await row(booking.id);
    const total = before.rental_total_sen + before.service_fee_sen + before.deposit_sen;
    const balanceBefore = await balance();
    const url = `/host/bookings/${booking.id}`;
    const section = host.locator('#cancel');

    // --- The page shows the cost first: the renter gets everything back, the host pays RM50 ---
    await host.goto(url);
    await expect(section).toBeVisible();
    await expect(host.getByTestId('host-cancel-refund')).toHaveText(rm(total));
    await expect(host.getByTestId('host-cancel-penalty')).toHaveText('RM50');
    await expect(section).toContainText('Sepenuhnya: sewa, caj perkhidmatan dan deposit.');
    await expectNoHorizontalOverflow(host, 'host cancel (ms)');
    await setLanguage(host, 'en');
    await expect(section.getByRole('heading', { name: 'Cancel booking' })).toBeVisible();
    await expect(section).toContainText('Penalty taken from your balance');
    await expectNoHorizontalOverflow(host, 'host cancel (en)');
    await setLanguage(host, 'ms');

    // --- A reason of ten characters is needed: a short one is refused, after the confirm step, and nothing is cancelled ---
    await expect(section.locator('#host-cancel-reason')).toHaveAttribute('required', '');
    await section.locator('#host-cancel-reason').fill('Rosak');
    await section.getByRole('button', { name: 'Batalkan tempahan' }).click();
    await expect(host.getByRole('dialog')).toContainText(`penalti RM50 ditolak daripada baki anda`);
    await expect(host.getByRole('dialog')).toContainText(rm(total));
    await host.getByRole('button', { name: 'Batal', exact: true }).click();
    await expect(host.getByRole('dialog')).toBeHidden();
    expect((await row(booking.id)).status).toBe('confirmed');
    await section.getByRole('button', { name: 'Batalkan tempahan' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(section.getByRole('alert')).toContainText('sekurang-kurangnya 10');
    expect((await row(booking.id)).status).toBe('confirmed');

    // --- A valid reason: confirmed, cancelled, and back on the page with a notice ---
    const reason = 'Kereta masuk bengkel secara tiba-tiba';
    await section.locator('#host-cancel-reason').fill(reason);
    await section.getByRole('button', { name: 'Batalkan tempahan' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host).toHaveURL(/\?cancelled=1/);
    await expect(host.getByTestId('host-cancelled-notice')).toBeVisible();
    await expect(host.locator('#cancel')).toHaveCount(0);

    // --- The renter is refunded in full, the host earns nothing and pays RM50 ---
    const cancelled = await row(booking.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancellation_outcome).toMatchObject({ by: 'host', refundPct: 100, hostEarningSen: 0, hostPenaltySen: 5000 });
    expect(cancelled.cancellation_settled_at).not.toBeNull();
    // The rental and the service fee are queued now; the deposit goes back through its release.
    expect((await refunds(booking.id)).map((r) => [r.purpose, r.amount_sen])).toEqual([
      ['rental', before.rental_total_sen],
      ['service_fee', before.service_fee_sen],
    ]);
    expect(cancelled.deposit_release_at).not.toBeNull();
    expect((await db.from('host_ledger').select('kind, amount_sen, idempotency_key').eq('booking_id', booking.id)).data).toEqual([
      { kind: 'penalty', amount_sen: -5000, idempotency_key: `cancel:${booking.id}:penalty` },
    ]);
    expect(await balance()).toBe(balanceBefore - 5000);
    const { data: stored } = await db.from('bookings').select('cancelled_by, cancellation_reason').eq('id', booking.id).single();
    expect(stored).toEqual({ cancelled_by: 'host', cancellation_reason: reason });
    const { data: audits } = await db.from('audit_log').select('metadata').eq('booking_id', booking.id).eq('action', 'host.booking_cancelled');
    expect(audits).toHaveLength(1);
    expect(audits![0].metadata).toMatchObject({ host_id: hostId, reason, penalty_sen: 5000, refund_sen: total });

    // The renter is told it was the host and what goes back; the host is told the penalty.
    const { data: mails } = await db.from('email_outbox').select('to_email, template, data').eq('booking_id', booking.id).in('template', ['booking_cancelled', 'host_booking_cancelled']);
    expect(mails!.find((m) => m.template === 'booking_cancelled')).toMatchObject({
      to_email: renterMail,
      data: { by: 'host', refund: { rental_sen: before.rental_total_sen, service_fee_sen: before.service_fee_sen, deposit_sen: before.deposit_sen, total_sen: total } },
    });
    expect(mails!.find((m) => m.template === 'host_booking_cancelled')?.data).toMatchObject({ by: 'host', host_earning_sen: 0, host_penalty_sen: 5000 });

    // --- The third cancellation within 90 days queued one alert for the admin ---
    const alerts = await flagMails();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ to_email: 'admin', data: { host_id: hostId, count: 3, days: 90 } });

    // --- The admin's Today page lists the flagged host; the host page lists the three cancellations with their reasons ---
    await admin.goto('/admin');
    const flagged = admin.locator('#flagged-hosts');
    await expect(flagged.locator(`a[href^="/admin/hosts/${hostId}"]`)).toContainText('3 pembatalan dalam 90 hari');
    await expect(flagged.getByRole('heading').first()).toContainText(/Hos yang kerap membatalkan \([1-9]\d*\)/);
    await setLanguage(admin, 'en');
    await expect(flagged.getByRole('heading').first()).toContainText(/Hosts cancelling often \([1-9]\d*\)/);
    await expectNoHorizontalOverflow(admin, 'admin today with a flagged host (en)');
    await setLanguage(admin, 'ms');
    await admin.goto(`/admin/hosts/${hostId}`);
    await expect(admin.getByTestId('host-flagged')).toBeVisible();
    const listed = admin.getByTestId('host-cancellation');
    await expect(listed).toHaveCount(3);
    for (const b of [...earlier, booking]) await expect(listed.locator(`a[href="/admin/bookings/${b.id}"]`)).toContainText(b.reference);
    await expect(listed.first()).toContainText(reason);
    await expectNoHorizontalOverflow(admin, 'admin host page with cancellations (ms)');

    // --- Outside the window a cancellation no longer counts: aged 91 days, the host is no longer flagged ---
    await db.from('bookings').update({ cancelled_at: new Date(Date.now() - 91 * 86_400_000).toISOString() }).eq('id', earlier[0].id);
    await admin.goto('/admin');
    await expect(flagged.locator(`a[href^="/admin/hosts/${hostId}"]`)).toHaveCount(0);
    await admin.goto(`/admin/hosts/${hostId}`);
    await expect(admin.getByTestId('host-flagged')).toHaveCount(0);
    await expect(admin.getByTestId('host-cancellation')).toHaveCount(2);
  });
  /** Puts the pickup time `minutes` from now (negative: in the past), the return a day after it. */
  const movePickup = (id: string, minutes: number) => {
    const start = new Date(Date.now() + minutes * 60_000);
    return db.from('bookings').update({ starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 86_400_000).toISOString() }).eq('id', id);
  };

  test('a host cannot mark a no-show early, marks it after the wait, and earns under the last tier', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-noshow-renter-${tag}`);
    emails.push(renterMail);
    const { id: renterId } = await newPage(browser, renterMail);
    const { page: host } = await newPage(browser, testEmail(`host-ns${tag}`));
    const booking = await paidBooking(klLocal(2, 10), renterMail, renterId, noShowCar!.id);
    const before = await row(booking.id);
    const url = `/host/bookings/${booking.id}`;
    const section = host.locator('#no-show');
    const { data: wait } = await db.from('app_settings').select('no_show_wait_minutes').eq('id', 1).single();
    expect(wait?.no_show_wait_minutes).toBe(120);

    // --- Before the pickup time and during the wait: no button, only the time from which it can be marked ---
    for (const minutes of [60, -100]) {
      await movePickup(booking.id, minutes);
      await host.goto(url);
      await expect(section.getByTestId('host-no-show-wait')).toContainText('Anda boleh menanda penyewa tidak hadir selepas');
      await expect(section.getByRole('button', { name: 'Tandakan tidak hadir' })).toHaveCount(0);
    }
    await setLanguage(host, 'en');
    await expect(section.getByTestId('host-no-show-wait')).toContainText('You can mark the renter as not having shown up after');
    await expectNoHorizontalOverflow(host, 'host no-show waiting (en)');
    await setLanguage(host, 'ms');

    // --- The wait has passed on the page: the amounts under the last tier of the Moderate rule (50% of the rental) ---
    await movePickup(booking.id, -121);
    await host.goto(url);
    const refundRental = Math.round(before.rental_total_sen / 2);
    const kept = before.rental_total_sen - refundRental;
    const commission = Math.round((kept * Number(before.commission_pct)) / 100);
    await expect(section.getByTestId('host-no-show-refund')).toHaveText(rm(refundRental + before.deposit_sen));
    await expect(section.getByTestId('host-no-show-earning')).toHaveText(rm(kept - commission));
    await expectNoHorizontalOverflow(host, 'host no-show (ms)');
    await setLanguage(host, 'en');
    await expect(section.getByRole('heading', { name: 'Renter did not show up' })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Mark as no-show' })).toBeVisible();
    await expectNoHorizontalOverflow(host, 'host no-show (en)');
    await setLanguage(host, 'ms');

    // --- The server decides with its own clock: the page was opened late enough, but the wait has not passed now ---
    await movePickup(booking.id, -100);
    await section.getByRole('button', { name: 'Tandakan tidak hadir' }).click();
    await expect(host.getByRole('dialog')).toContainText(rm(refundRental + before.deposit_sen));
    await host.getByRole('button', { name: 'Batal', exact: true }).click();
    expect((await row(booking.id)).status).toBe('confirmed');
    await section.getByRole('button', { name: 'Tandakan tidak hadir' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(section.getByRole('alert')).toContainText('hanya boleh ditanda tidak hadir selepas');
    expect((await row(booking.id)).status).toBe('confirmed');

    // --- The wait has passed: confirmed, the booking is closed and the host sees the notice ---
    await movePickup(booking.id, -121);
    await section.getByRole('button', { name: 'Tandakan tidak hadir' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host).toHaveURL(/\?cancelled=no_show/);
    await expect(host.getByTestId('host-no-show-notice')).toBeVisible();
    await expect(host.locator('#no-show')).toHaveCount(0);
    await expect(host.locator('#cancel')).toHaveCount(0);

    // --- The books: half the rental and the deposit go back; the host earns the other half less commission, no penalty ---
    const cancelled = await row(booking.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancellation_outcome).toMatchObject({ by: 'no_show', refundPct: 50, hostEarningSen: kept - commission, hostPenaltySen: 0 });
    expect(cancelled.cancellation_settled_at).not.toBeNull();
    expect(await refunds(booking.id)).toEqual([{ purpose: 'rental', amount_sen: refundRental, status: 'pending', idempotency_key: `cancel:${booking.id}:rental` }]);
    expect(cancelled.deposit_release_at).not.toBeNull();
    expect((await db.from('host_ledger').select('kind, amount_sen').eq('booking_id', booking.id)).data).toEqual([{ kind: 'earning', amount_sen: kept - commission }]);
    const { data: audits } = await db.from('audit_log').select('metadata').eq('booking_id', booking.id).eq('action', 'booking.no_show_marked');
    expect(audits).toHaveLength(1);
    expect(audits![0].metadata).toMatchObject({ by: 'host', handover_refused: false, refund_sen: refundRental + before.deposit_sen, host_earning_sen: kept - commission });
    const { data: mails } = await db.from('email_outbox').select('to_email, template, data').eq('booking_id', booking.id).in('template', ['booking_cancelled', 'host_booking_cancelled']);
    expect(mails!.find((m) => m.template === 'booking_cancelled')).toMatchObject({ to_email: renterMail, data: { by: 'no_show' } });
    expect(mails!.find((m) => m.template === 'host_booking_cancelled')?.data).toMatchObject({ by: 'no_show', host_earning_sen: kept - commission });
  });

  test('an admin settles a handover the host refused, as a no-show at once or with a full refund, and the host cannot mark a no-show', async ({ browser }, testInfo) => {
    test.setTimeout(300_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`rules-refused-renter-${tag}`);
    const adminMail = testEmail(`rules-refused-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { id: renterId } = await newPage(browser, renterMail);
    const { page: admin, id: adminId } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminId);
    const { page: host } = await newPage(browser, testEmail(`host-ns${tag}`));
    const first = await paidBooking(klLocal(4, 10), renterMail, renterId, noShowCar!.id);
    const second = await paidBooking(klLocal(7, 10), renterMail, renterId, noShowCar!.id);
    const a = await row(first.id);
    // As refuseHandover records it: the time on the booking, the reason in handover_notes (which the renter cannot read).
    const refuse = async (id: string) => {
      await db.from('bookings').update({ handover_refused_at: new Date().toISOString() }).eq('id', id);
      await db.from('handover_notes').insert({ booking_id: id, kind: 'refused', note: 'Lesen tidak sepadan' });
    };
    await refuse(first.id);
    await refuse(second.id);

    // --- The host who refused cannot mark a no-show: the page says it waits for the admin ---
    await movePickup(second.id, -300);
    await host.goto(`/host/bookings/${second.id}`);
    await expect(host.locator('#no-show').getByTestId('host-no-show-waits')).toContainText('Admin akan memutuskan langkah seterusnya');
    await expect(host.getByRole('button', { name: 'Tandakan tidak hadir' })).toHaveCount(0);
    // The host reads the reason through row level security on handover_notes.
    await expect(host.getByTestId('handover-refused')).toContainText('Lesen tidak sepadan');
    await movePickup(second.id, 60 * 24 * 7);

    // --- The admin sees both ways with their amounts; a full refund returns all of it and the host earns nothing ---
    const total = a.rental_total_sen + a.service_fee_sen + a.deposit_sen;
    const half = Math.round(a.rental_total_sen / 2);
    const kept = a.rental_total_sen - half;
    const commission = Math.round((kept * Number(a.commission_pct)) / 100);
    await admin.goto(`/admin/bookings/${first.id}`);
    const refusedSection = admin.locator('#refused');
    await expect(refusedSection.getByTestId('refused-full-refund')).toHaveText(rm(total));
    await expect(refusedSection.getByTestId('refused-full-earning')).toHaveText('RM0');
    await expect(refusedSection.getByTestId('refused-no-show-refund')).toHaveText(rm(half + a.deposit_sen));
    await expect(refusedSection.getByTestId('refused-no-show-earning')).toHaveText(rm(kept - commission));
    await expectNoHorizontalOverflow(admin, 'admin refused handover (ms)');
    await setLanguage(admin, 'en');
    await expect(refusedSection.getByRole('button', { name: 'Treat as a no-show' })).toBeVisible();
    await expect(refusedSection.getByRole('button', { name: 'Full refund' })).toBeVisible();
    await expectNoHorizontalOverflow(admin, 'admin refused handover (en)');
    await setLanguage(admin, 'ms');
    await refusedSection.getByRole('button', { name: 'Bayaran balik penuh' }).click();
    await expect(admin.getByRole('dialog')).toContainText(rm(total));
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(admin.getByTestId('cancellation-settlement')).toContainText('Admin (bayaran balik penuh)');
    const full = await row(first.id);
    expect(full.cancellation_outcome).toMatchObject({ by: 'admin_full', refundPct: 100, hostEarningSen: 0 });
    expect(full.cancellation_settled_at).not.toBeNull();
    expect((await refunds(first.id)).map((r) => [r.purpose, r.amount_sen])).toEqual([['rental', a.rental_total_sen], ['service_fee', a.service_fee_sen]]);
    await expect(admin.locator('#refused')).toHaveCount(0);

    // --- As a no-show: the pickup time is still ahead, yet it is allowed at once; the last tier gives the host its half ---
    await admin.goto(`/admin/bookings/${second.id}`);
    await admin.locator('#refused').getByRole('button', { name: 'Kira sebagai tidak hadir' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(admin.getByTestId('cancellation-settlement')).toContainText('Penyewa tidak hadir · bayaran balik sewa 50%');
    const noShow = await row(second.id);
    expect(noShow.cancellation_outcome).toMatchObject({ by: 'no_show', refundPct: 50, hostEarningSen: kept - commission });
    expect(noShow.cancellation_settled_at).not.toBeNull();
    const { data: audits } = await db.from('audit_log').select('action, metadata').eq('booking_id', second.id).eq('action', 'booking.no_show_marked');
    expect(audits).toHaveLength(1);
    expect(audits![0].metadata).toMatchObject({ by: 'admin', handover_refused: true });
  });
});

/**
 * Request-first booking. A car set to take requests shows it on its page, and the quote page sends a request instead
 * of a payment. The host sees the request waiting first, with the time left, and accepts or declines it on the
 * booking page. The renter sees where the request stands, and "Pay now" only once it is accepted; the payment is the
 * database function the Billplz callback calls. A declined request frees its dates at once; an unanswered one lapses
 * when the scheduled task runs and frees its dates too. All records use *@example.test and are removed afterwards.
 */
test.describe('booking by request', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  let car: Awaited<ReturnType<typeof createCommunityCar>> | null = null;
  let communityBefore = false;
  const bookingIds: string[] = [];
  const userIds: string[] = [];
  const emails: string[] = [];

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }
  const state = async (id: string) =>
    (await db.from('bookings').select('status, approval_status, payment_status, pay_by').eq('id', id).single()).data as {
      status: string;
      approval_status: string;
      payment_status: string;
      pay_by: string | null;
    };
  const held = async (id: string) => ((await db.from('occupancy').select('kind').eq('booking_id', id)).data ?? []).map((o) => o.kind);
  const free = async (fromLocal: string, toLocal: string) =>
    (await db.rpc('vehicle_is_available', { p_vehicle_id: car!.id, p_starts_at: klIso(fromLocal), p_ends_at: klIso(toLocal) })).data as boolean;
  /** A request made the way the quote page makes one, for the tests that are not about the quote page. */
  async function request(fromLocal: string, toLocal: string, email: string, renter: string): Promise<{ id: string; reference: string }> {
    const { data, error } = await db.rpc('create_vehicle_request', {
      p_vehicle_id: car!.id, p_starts_at: klIso(fromLocal), p_ends_at: klIso(toLocal),
      p_name: 'Aina Binti Ali', p_email: email, p_phone: '012-345 6789', p_locale: 'ms', p_renter_id: renter,
    });
    if (error) throw new Error(`Could not create the test request: ${error.message}`);
    bookingIds.push(data.booking_id);
    return { id: data.booking_id, reference: data.reference };
  }

  test.beforeAll(async ({}, testInfo) => {
    db = serviceClient();
    car = await createCommunityCar(`rq${testInfo.project.name}`);
    await db.from('vehicles').update({ booking_mode: 'request' }).eq('id', car.id);
    // Community bookings are open for these tests only.
    const { data: settings } = await db.from('app_settings').select('community_bookings_enabled').eq('id', 1).single();
    communityBefore = settings?.community_bookings_enabled ?? false;
    await db.from('app_settings').update({ community_bookings_enabled: true }).eq('id', 1);
  });

  test.afterAll(async () => {
    if (!db) return;
    await db.from('app_settings').update({ community_bookings_enabled: communityBefore }).eq('id', 1);
    if (bookingIds.length) await db.from('email_outbox').delete().in('booking_id', bookingIds);
    // A booking keeps its handover notes, so they go first.
    if (bookingIds.length) await db.from('handover_notes').delete().in('booking_id', bookingIds);
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    if (car) await car.remove();
    await db.from('email_outbox').delete().in('to_email', emails);
    for (const id of new Set(userIds)) await db.auth.admin.deleteUser(id);
  });

  test('a renter requests a request-first car, the host accepts, the renter pays, and the booking is confirmed; a second request is declined and its dates are free again', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`request-a-${tag}`);
    const otherMail = testEmail(`request-b-${tag}`);
    emails.push(renterMail, otherMail);
    const { page: renter } = await newPage(browser, renterMail);
    const { page: host } = await newPage(browser, testEmail(`host-rq${tag}`));
    const from = klLocal(9, 10);
    const to = klLocal(10, 10);

    // --- The car says it takes requests, and the quote page sends one: nothing is charged until the host accepts ---
    await renter.goto(`/cars/${car!.id}`);
    await expect(renter.getByTestId('car-request-first')).toHaveText('Minta dahulu: pemilik mengesahkan sebelum anda membayar.');
    await setLanguage(renter, 'en');
    await expect(renter.getByTestId('car-request-first')).toHaveText('Request first: the owner confirms before you pay.');
    await setLanguage(renter, 'ms');
    await renter.goto(`/book?car=${car!.id}&from=${from}&to=${to}`);
    await expect(renter.getByTestId('send-request')).toHaveText('Hantar permintaan');
    await expect(renter.getByRole('button', { name: /Teruskan ke bayaran/ })).toHaveCount(0);
    await expect(renter.getByTestId('request-note')).toContainText('Tiada caj sehingga pemilik menerima permintaan anda');
    await expectNoHorizontalOverflow(renter, 'request quote (ms)');
    await renter.locator('#name').fill('Aina Binti Ali');
    await renter.locator('#phone').fill('012-345 6789');
    await renter.locator('input[name="agree"]').check();
    await renter.getByTestId('send-request').click();
    await expect(renter).toHaveURL(/\/bookings\/[0-9a-f-]{36}\?requested=1/);
    const bookingId = /\/bookings\/([0-9a-f-]{36})/.exec(renter.url())![1];
    bookingIds.push(bookingId);
    expect(await state(bookingId)).toMatchObject({ status: 'pending_payment', approval_status: 'pending', payment_status: 'unpaid', pay_by: null });
    expect((await db.from('payments').select('id').eq('booking_id', bookingId)).data).toEqual([]);
    expect(await held(bookingId)).toEqual(['hold']);

    // --- The renter sees the request waiting, the time left, and no payment to make ---
    await expect(renter.getByTestId('request-sent-notice')).toBeVisible();
    await expect(renter.getByTestId('next-request_waiting')).toContainText('Menunggu jawapan pemilik');
    await expect(renter.getByTestId('request-time-left')).toContainText('Masa tinggal:');
    await expect(renter.getByTestId('request-status')).toHaveText('Menunggu jawapan pemilik');
    await expect(renter.getByTestId('pay-request')).toHaveCount(0);
    await expect(renter.locator('main')).not.toContainText('Bayar sekarang');
    await expect(renter.locator('main')).not.toContainText('tamat tempoh');
    await expectNoHorizontalOverflow(renter, 'request waiting (ms)');

    // --- The host sees it first in their list, with the time left, and accepts it ---
    const reference = (await db.from('bookings').select('reference').eq('id', bookingId).single()).data!.reference as string;
    await host.goto('/host/bookings');
    const waiting = host.getByTestId('host-requests-waiting');
    await expect(waiting).toContainText(reference);
    await expect(waiting.getByTestId('host-request-time-left')).toContainText('Jawab dalam');
    await host.goto(`/host/bookings/${bookingId}`);
    const panel = host.getByTestId('host-request');
    await expect(panel).toContainText('Permintaan: menunggu jawapan hos');
    await expect(host.getByTestId('host-request-time-left')).toBeVisible();
    await expectNoHorizontalOverflow(host, 'host request (ms)');
    await panel.getByRole('button', { name: 'Terima permintaan' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(panel).toContainText('Diterima: menunggu bayaran');
    await expect(panel.getByRole('button', { name: 'Terima permintaan' })).toHaveCount(0);
    const accepted = await state(bookingId);
    expect(accepted).toMatchObject({ status: 'pending_payment', approval_status: 'accepted', payment_status: 'unpaid' });
    expect(new Date(accepted.pay_by!).getTime()).toBeGreaterThan(Date.now());
    expect((await db.from('email_outbox').select('template, to_email').eq('booking_id', bookingId).eq('template', 'request_accepted')).data).toEqual([
      { template: 'request_accepted', to_email: renterMail },
    ]);

    // --- Now the renter is asked to pay, by the end of the payment window ---
    await renter.goto(`/bookings/${bookingId}`);
    await expect(renter.getByTestId('next-request_accepted')).toContainText('Diterima: bayar untuk mengesahkan');
    await expect(renter.getByTestId('pay-request').getByRole('button')).toContainText('Bayar sekarang');
    await expect(renter.getByTestId('request-time-left')).toBeVisible();
    await expectNoHorizontalOverflow(renter, 'request accepted (ms)');

    // --- The renter pays (Billplz confirms through the callback's function) and the booking is confirmed ---
    const { data: booking } = await db.from('bookings').select('total_sen').eq('id', bookingId).single();
    const bill = `bill_e2e_${RUN}_${bookingId}`;
    await db.from('payments').insert({ booking_id: bookingId, provider: 'billplz', checkout_session_id: bill, amount_sen: booking!.total_sen, status: 'open' });
    const paid = await db.rpc('record_payment_success', { p_booking_id: bookingId, p_checkout_session_id: bill, p_payment_intent_id: bill, p_amount_sen: booking!.total_sen });
    expect(paid.data).toBe('paid');
    expect(await state(bookingId)).toMatchObject({ status: 'confirmed', approval_status: 'accepted', payment_status: 'paid' });
    expect(await held(bookingId)).toEqual(['booking']);
    await renter.goto(`/bookings/${bookingId}`);
    await expect(renter.getByTestId('request-status')).toHaveCount(0);
    await expect(renter.getByTestId('pay-request')).toHaveCount(0);
    await host.goto(`/host/bookings/${bookingId}`);
    await expect(host.getByTestId('host-request')).toContainText('Diterima dan dibayar');

    // --- A second request, for other dates, is declined: the renter is told, and the dates are free again at once ---
    const { page: other, id: otherId } = await newPage(browser, otherMail);
    const second = await request(klLocal(12, 10), klLocal(13, 10), otherMail, otherId);
    expect(await free(klLocal(12, 10), klLocal(13, 10))).toBe(false);
    await host.goto(`/host/bookings/${second.id}`);
    await host.getByTestId('host-request').getByRole('button', { name: 'Tolak permintaan' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host.getByTestId('host-request')).toContainText('Permintaan ditolak');
    expect(await state(second.id)).toMatchObject({ status: 'expired', approval_status: 'declined', payment_status: 'unpaid' });
    expect(await held(second.id)).toEqual([]);
    expect(await free(klLocal(12, 10), klLocal(13, 10))).toBe(true);
    await other.goto(`/bookings/${second.id}`);
    await expect(other.getByTestId('next-request_declined')).toContainText('Permintaan ditolak');
    await expect(other.getByTestId('next-request_declined')).toContainText('Tiada caj dibuat.');
    await expect(other.getByTestId('request-status')).toHaveText('Permintaan ditolak');
    await expect(other.getByTestId('pay-request')).toHaveCount(0);
    await expect(other.locator('main')).not.toContainText('Bayaran tidak');
    await setLanguage(other, 'en');
    await expect(other.getByTestId('next-request_declined')).toContainText('Request declined');
    await expectNoHorizontalOverflow(other, 'request declined (en)');
    // The quote page offers the freed dates to the next renter.
    await other.goto(`/book?car=${car!.id}&from=${klLocal(12, 10)}&to=${klLocal(13, 10)}`);
    await expect(other.getByTestId('send-request')).toHaveText('Send request');
  });

  test('a pending request shows no pay button, and an unanswered one lapses for both sides and frees its dates', async ({ browser, request: api }, testInfo) => {
    test.setTimeout(180_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`request-lapse-${tag}`);
    emails.push(renterMail);
    const { page: renter, id: renterId } = await newPage(browser, renterMail);
    const { page: host } = await newPage(browser, testEmail(`host-rq${tag}`));
    const from = klLocal(16, 10);
    const to = klLocal(17, 10);
    const pending = await request(from, to, renterMail, renterId);

    // --- Waiting: no payment is offered ---
    await renter.goto(`/bookings/${pending.id}`);
    await expect(renter.getByTestId('next-request_waiting')).toBeVisible();
    await expect(renter.getByTestId('pay-request')).toHaveCount(0);
    await expect(renter.getByTestId('next-unpaid')).toHaveCount(0);

    // --- The answer time passes and the scheduled task runs ---
    const past = new Date(Date.now() - 60_000).toISOString();
    await db.from('bookings').update({ host_respond_by: past, hold_expires_at: past }).eq('id', pending.id);
    await db.from('occupancy').update({ expires_at: past }).eq('booking_id', pending.id);
    const tick = await api.post('/api/cron/tick', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
    expect(tick.ok()).toBe(true);
    expect(await state(pending.id)).toMatchObject({ status: 'expired', approval_status: 'lapsed', payment_status: 'unpaid' });
    expect(await held(pending.id)).toEqual([]);
    expect(await free(from, to)).toBe(true);
    const { data: lapsedMail } = await db.from('email_outbox').select('template, to_email').eq('booking_id', pending.id).in('template', ['request_lapsed', 'host_request_lapsed']).order('template');
    expect(lapsedMail).toEqual([
      { template: 'host_request_lapsed', to_email: 'host' },
      { template: 'request_lapsed', to_email: renterMail },
    ]);

    // --- The renter sees it lapsed, with nothing to pay and no failed payment ---
    await renter.goto(`/bookings/${pending.id}`);
    await expect(renter.getByTestId('next-request_lapsed')).toContainText('Tiada jawapan dalam masa');
    await expect(renter.getByTestId('request-status')).toHaveText('Tiada jawapan dalam masa');
    await expect(renter.getByTestId('pay-request')).toHaveCount(0);
    await renter.goto('/bookings');
    await expect(renter.locator('main')).toContainText(pending.reference);

    // --- The host sees it lapsed, cannot answer it, and it is no longer waiting in their list ---
    await host.goto(`/host/bookings/${pending.id}`);
    await expect(host.getByTestId('host-request')).toContainText('Permintaan tamat: tiada jawapan');
    await expect(host.getByRole('button', { name: 'Terima permintaan' })).toHaveCount(0);
    await host.goto('/host/bookings');
    await expect(host.getByTestId('host-requests-waiting')).toHaveCount(0);
    await expect(host.locator('main')).toContainText(pending.reference);
  });
});

/**
 * The whole journey of a community booking, from the admin opening community bookings to the host being paid.
 *
 * The admin switches community bookings on with the settings form, which refuses while an item of the opening
 * checklist is open (here the host terms) and confirms the fees when it is saved. A renter asks for a car that takes
 * requests, the host accepts, the renter pays (the database function the Billplz callback calls), the renter's
 * driver is verified and the agreement signed, the car is picked up and returned without a problem, the deposit goes
 * back, the host's earning is recorded and the admin records the payout. Every money step is checked in sen.
 *
 * Settings, price limits and agreement templates are arranged for the test and put back afterwards.
 */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const photo = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: JPEG });

type TemplateRow = { id: string; locale: string; version: number; status: string; body: string; published_at: string | null; published_by: string | null };
type ModelRow = { id: string; status: string; min_daily_rate_sen: number | null; max_daily_rate_sen: number | null };

test.describe('a community booking from request to payout', () => {
  test.describe.configure({ mode: 'serial' });

  let db: SupabaseClient;
  let car: Awaited<ReturnType<typeof createCommunityCar>> | null = null;
  let hostId = '';
  let settingsBefore: Record<string, unknown> | null = null;
  let modelsBefore: ModelRow[] = [];
  let templatesBefore: TemplateRow[] = [];
  const bookingIds: string[] = [];
  const userIds: string[] = [];
  const emails: string[] = [];

  async function newPage(browser: Browser, email: string): Promise<{ page: Page; id: string }> {
    const page = await (await browser.newContext()).newPage();
    const id = await signIn(page, email);
    userIds.push(id);
    return { page, id };
  }

  const namesBothInBoth = (body: string) => body.includes('{{host_name}}') && body.includes('{{total_paid}}');

  /** What an admin would have done to make the checklist's other items complete: price limits, a published host agreement. */
  async function arrangeChecklist(): Promise<void> {
    await db.from('app_settings').update({ renter_fee_pct: 5, host_commission_pct: 10, deposit_release_hours: 0, fees_confirmed: false, community_bookings_enabled: false, host_terms_ms: '', host_terms_en: '' }).eq('id', 1);
    modelsBefore = ((await db.from('vehicle_models').select('id, status, min_daily_rate_sen, max_daily_rate_sen')).data ?? []) as ModelRow[];
    for (const model of modelsBefore.filter((m) => m.min_daily_rate_sen === null || m.max_daily_rate_sen === null)) {
      await db.from('vehicle_models').update({ min_daily_rate_sen: model.min_daily_rate_sen ?? 5000, max_daily_rate_sen: model.max_daily_rate_sen ?? 100_000 }).eq('id', model.id);
    }
    templatesBefore = ((await db.from('agreement_templates').select('id, locale, version, status, body, published_at, published_by')).data ?? []) as TemplateRow[];
    for (const locale of ['ms', 'en']) {
      if (templatesBefore.some((t) => t.locale === locale && t.status === 'published' && namesBothInBoth(t.body))) continue;
      const pick = templatesBefore.filter((t) => t.locale === locale && t.status !== 'published' && namesBothInBoth(t.body)).sort((a, b) => b.version - a.version)[0];
      if (!pick) throw new Error(`No ${locale} agreement template names the host and the total paid.`);
      await db.from('agreement_templates').update({ status: 'archived' }).eq('locale', locale).eq('status', 'published');
      await db.from('agreement_templates').update({ status: 'published', published_at: new Date().toISOString() }).eq('id', pick.id);
    }
  }

  test.beforeAll(async ({}, testInfo) => {
    db = serviceClient();
    const { data: settings } = await db
      .from('app_settings')
      .select('community_bookings_enabled, fees_confirmed, host_terms_ms, host_terms_en, renter_fee_pct, host_commission_pct, deposit_release_hours')
      .eq('id', 1)
      .single();
    settingsBefore = settings;
    car = await createCommunityCar(`flow${testInfo.project.name}`);
    const { data: row } = await db.from('vehicles').select('host_id').eq('id', car.id).single();
    hostId = row!.host_id as string;
    await db.from('vehicles').update({ booking_mode: 'request', cancellation_preset: 'moderate' }).eq('id', car.id);
    await db.from('hosts').update({ bank_name: 'Maybank', bank_account_name: 'Zainab Binti Ahmad', bank_account_no: '5566778899' }).eq('id', hostId);
  });

  test.afterAll(async () => {
    if (!db) return;
    if (settingsBefore) await db.from('app_settings').update(settingsBefore).eq('id', 1);
    for (const model of modelsBefore) await db.from('vehicle_models').update({ min_daily_rate_sen: model.min_daily_rate_sen, max_daily_rate_sen: model.max_daily_rate_sen }).eq('id', model.id);
    // The published template of a language goes back last: only one may be published at a time.
    for (const wasPublished of [false, true]) {
      for (const t of templatesBefore.filter((x) => (x.status === 'published') === wasPublished)) {
        await db.from('agreement_templates').update({ status: t.status, published_at: t.published_at, published_by: t.published_by }).eq('id', t.id);
      }
    }
    const walk = async (bucket: string, prefix: string) => {
      const { data } = await db.storage.from(bucket).list(prefix, { limit: 100 });
      for (const entry of data ?? []) {
        if (entry.id === null) await walk(bucket, `${prefix}/${entry.name}`);
        else await db.storage.from(bucket).remove([`${prefix}/${entry.name}`]);
      }
    };
    for (const id of bookingIds) for (const bucket of ['agreements', 'handover-photos']) await walk(bucket, id);
    for (const id of new Set(userIds)) await walk('renter-documents', id);
    if (bookingIds.length) await db.from('email_outbox').delete().in('booking_id', bookingIds);
    // A booking keeps its handover notes, so they go first.
    if (bookingIds.length) await db.from('handover_notes').delete().in('booking_id', bookingIds);
    if (bookingIds.length) await db.from('bookings').delete().in('id', bookingIds);
    // The host's payouts go with the host, before the admin who recorded them.
    if (car) await car.remove();
    await db.from('email_outbox').delete().in('to_email', emails);
    for (const id of new Set(userIds)) await db.auth.admin.deleteUser(id);
  });

  test('the admin opens community bookings, and a booking goes from request to payout', async ({ browser, request: api }, testInfo) => {
    test.setTimeout(480_000);
    const tag = testInfo.project.name;
    const renterMail = testEmail(`flow-renter-${tag}`);
    const adminMail = testEmail(`flow-admin-${tag}`);
    emails.push(renterMail, adminMail);
    const { page: admin, id: adminUser } = await newPage(browser, adminMail);
    await db.from('profiles').update({ role: 'admin' }).eq('id', adminUser);
    const { page: renter } = await newPage(browser, renterMail);
    const { page: host } = await newPage(browser, testEmail(`host-flow${tag}`));
    await arrangeChecklist();

    // --- Opening: Today lists what is open; the form refuses until the host terms are written, and saving it confirms the fees ---
    await admin.goto('/admin');
    const community = admin.locator('#community');
    await expect(community).toContainText('Sebelum membuka tempahan komuniti');
    for (const [item, state] of [['Had harga', 'selesai'], ['Terma hos', 'belum'], ['Perjanjian yang menamakan hos', 'selesai'], ['Yuran perkhidmatan dan komisen', 'belum'], ['Peraturan pembatalan', 'selesai']]) {
      await expect(community.locator('li', { hasText: item }), item).toContainText(state);
    }
    await admin.goto('/admin/settings');
    const hosting = admin.locator('#hosting');
    await expect(hosting.getByTestId('fees-unconfirmed')).toBeVisible();
    await hosting.getByLabel('Benarkan tempahan untuk kereta komuniti').setChecked(true);
    await hosting.getByRole('button', { name: 'Simpan tetapan hos' }).click();
    await expect(hosting.getByRole('alert')).toContainText('Tempahan komuniti belum boleh dibuka');
    await expect(hosting.getByRole('alert')).toContainText('Terma hos (BM dan English)');
    // This save would confirm the fees, so only the terms hold it back; and a refusal changes nothing.
    await expect(hosting.getByRole('alert')).not.toContainText('Yuran perkhidmatan');
    expect((await db.from('app_settings').select('community_bookings_enabled, fees_confirmed').eq('id', 1).single()).data).toEqual({ community_bookings_enabled: false, fees_confirmed: false });
    await expectNoHorizontalOverflow(admin, 'refused opening (ms)');

    await hosting.locator('#hosting-host_terms_ms').fill('Terma hos ujian.');
    await hosting.locator('#hosting-host_terms_en').fill('Test host terms.');
    await hosting.getByLabel('Benarkan tempahan untuk kereta komuniti').setChecked(true);
    await hosting.getByRole('button', { name: 'Simpan tetapan hos' }).click();
    await expect(hosting.getByRole('status')).toContainText('Tetapan hos disimpan');
    expect((await db.from('app_settings').select('community_bookings_enabled, fees_confirmed, renter_fee_pct, host_commission_pct').eq('id', 1).single()).data).toEqual({
      community_bookings_enabled: true, fees_confirmed: true, renter_fee_pct: 5, host_commission_pct: 10,
    });
    const { data: opened } = await db.from('audit_log').select('metadata').eq('action', 'settings.updated').eq('actor_id', adminUser).order('created_at', { ascending: false }).limit(1);
    expect(opened?.[0]?.metadata).toMatchObject({ community_bookings_enabled: true, fees_confirmed: { renter_fee_pct: 5, host_commission_pct: 10 } });
    expect((opened?.[0]?.metadata as { changed: string[] }).changed).toEqual(expect.arrayContaining(['community_bookings_enabled', 'fees_confirmed', 'host_terms_ms', 'host_terms_en']));
    await admin.goto('/admin');
    await expect(admin.locator('#community')).toHaveCount(0);

    // --- The renter asks for the car; the host accepts ---
    const from = klLocal(20, 10);
    const to = klLocal(21, 10);
    await renter.goto(`/book?car=${car!.id}&from=${from}&to=${to}`);
    await renter.locator('#name').fill('Aina Binti Ali');
    await renter.locator('#phone').fill('012-345 6789');
    await renter.locator('input[name="agree"]').check();
    await renter.getByTestId('send-request').click();
    await expect(renter).toHaveURL(/\/bookings\/[0-9a-f-]{36}\?requested=1/);
    const bookingId = /\/bookings\/([0-9a-f-]{36})/.exec(renter.url())![1];
    bookingIds.push(bookingId);
    const bookingUrl = `/bookings/${bookingId}`;
    const row = async () =>
      (await db.from('bookings').select('status, approval_status, payment_status, rental_status, deposit_status, rental_total_sen, service_fee_sen, commission_sen, host_earnings_sen, deposit_sen, total_sen, reference').eq('id', bookingId).single()).data!;
    expect(await row()).toMatchObject({ status: 'pending_payment', approval_status: 'pending', payment_status: 'unpaid' });
    expect((await db.from('payments').select('id').eq('booking_id', bookingId)).data).toEqual([]);

    await host.goto(`/host/bookings/${bookingId}`);
    await host.getByTestId('host-request').getByRole('button', { name: 'Terima permintaan' }).click();
    await host.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(host.getByTestId('host-request')).toContainText('Diterima: menunggu bayaran');
    expect(await row()).toMatchObject({ status: 'pending_payment', approval_status: 'accepted', payment_status: 'unpaid' });

    // --- The renter pays: RM200 rental, RM10 service fee (5%), RM300 deposit; the host will earn RM180 after the RM20 commission (10%) ---
    const quoted = await row();
    expect(quoted).toMatchObject({ rental_total_sen: 20000, service_fee_sen: 1000, commission_sen: 2000, host_earnings_sen: 18000, deposit_sen: 30000, total_sen: 51000 });
    const bill = `bill_e2e_${RUN}_${bookingId}`;
    await db.from('payments').insert({ booking_id: bookingId, provider: 'billplz', checkout_session_id: bill, amount_sen: quoted.total_sen, status: 'open' });
    const paid = await db.rpc('record_payment_success', { p_booking_id: bookingId, p_checkout_session_id: bill, p_payment_intent_id: bill, p_amount_sen: quoted.total_sen });
    expect(paid.data).toBe('paid');
    expect(await row()).toMatchObject({ status: 'confirmed', approval_status: 'accepted', payment_status: 'paid', deposit_status: 'collected' });
    expect((await db.from('payments').select('amount_sen, status').eq('booking_id', bookingId)).data).toEqual([{ amount_sen: 51000, status: 'succeeded' }]);

    // --- The renter's driver: details and documents, then the admin approves ---
    await renter.goto(bookingUrl);
    await expect(renter.getByTestId('next-details')).toBeVisible();
    const { data: link } = await db.from('booking_drivers').select('driver_id').eq('booking_id', bookingId).eq('is_primary', true).single();
    const driverId = link!.driver_id as string;
    await renter.goto(`/account/drivers/${driverId}?booking=${bookingId}`);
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
    await renter.reload();
    await renter.getByRole('button', { name: 'Hantar untuk semakan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('submitted');

    await admin.goto(`/admin/review/${driverId}`);
    await admin.locator('#verification').getByRole('button', { name: 'Luluskan pemandu' }).click();
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect.poll(async () => (await db.from('drivers').select('status').eq('id', driverId).single()).data?.status).toBe('approved');
    await expect.poll(async () => (await db.from('agreements').select('status').eq('booking_id', bookingId).maybeSingle()).data?.status).toBe('pending_signature');

    // --- The renter signs the agreement, which names the host and the total paid ---
    await renter.goto(`${bookingUrl}/agreement`);
    await expect(renter.getByTestId('agreement-body')).toContainText('E2E Host');
    await expect(renter.getByTestId('agreement-body')).toContainText('RM510');
    await renter.locator('input[name="accept"]').check();
    const pad = renter.getByTestId('signature-pad');
    await pad.scrollIntoViewIfNeeded();
    const rect = (await pad.boundingBox())!;
    await renter.mouse.move(rect.x + 20, rect.y + rect.height / 2);
    await renter.mouse.down();
    for (let i = 1; i <= 12; i += 1) await renter.mouse.move(rect.x + 20 + i * 12, rect.y + rect.height / 2 + (i % 2 ? -18 : 18), { steps: 3 });
    await renter.mouse.up();
    await renter.getByRole('button', { name: 'Tandatangan perjanjian' }).click();
    await expect(renter.getByTestId('agreement-signed')).toBeVisible({ timeout: 45_000 });
    expect((await db.from('agreements').select('status, signer_email').eq('booking_id', bookingId).single()).data).toEqual({ status: 'signed', signer_email: renterMail });

    // --- Pickup, then the return with no problem: the host's earning is recorded (RM200 less RM20) and the deposit is due back at once (0 hours) ---
    const adminUrl = `/admin/bookings/${bookingId}`;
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
    await expect.poll(async () => (await row()).rental_status).toBe('picked_up');
    await handOver('return', '45630', 'Simpan bacaan pulang', 'Sahkan pemulangan');
    await expect.poll(async () => (await row()).rental_status).toBe('returned');
    const earnings = async () => (await db.from('host_ledger').select('kind, amount_sen, payout_id').eq('booking_id', bookingId)).data ?? [];
    await expect.poll(earnings).toEqual([{ kind: 'earning', amount_sen: 18000, payout_id: null }]);
    await expect.poll(async () => (await db.from('bookings').select('deposit_release_at').eq('id', bookingId).single()).data?.deposit_release_at ?? null).not.toBeNull();

    // --- The scheduled task returns the deposit: RM300 waits in the refund queue for a bank transfer ---
    const tick = await api.post('/api/cron/tick', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
    expect(tick.status()).toBe(200);
    expect((await db.from('refunds').select('purpose, amount_sen, status, idempotency_key').eq('booking_id', bookingId)).data).toEqual([
      { purpose: 'deposit', amount_sen: 30000, status: 'pending', idempotency_key: `deposit-release:${bookingId}` },
    ]);
    // The earning was recorded once and the scheduled task did not add another.
    expect(await earnings()).toEqual([{ kind: 'earning', amount_sen: 18000, payout_id: null }]);

    // --- The admin records the payout: the host was owed RM180, and is owed nothing afterwards ---
    await admin.goto('/admin/payouts');
    const owed = admin.getByTestId(`payable-${hostId}`);
    await expect(owed.getByTestId('payable-balance')).toHaveText('RM180');
    const transfer = `FLOW-${RUN.toUpperCase()}-${tag.toUpperCase()}`;
    await owed.getByLabel('Rujukan pindahan bank').fill(transfer);
    await owed.getByRole('button', { name: 'Rekod bayaran' }).click();
    await expect(admin.getByRole('dialog')).toContainText('RM180');
    await admin.getByRole('button', { name: 'Ya, teruskan' }).click();
    await expect(admin.getByTestId(`payable-${hostId}`)).toHaveCount(0);
    const { data: payouts } = await db.from('host_payouts').select('id, amount_sen, reference, paid_by').eq('host_id', hostId);
    expect(payouts).toEqual([{ id: expect.any(String), amount_sen: 18000, reference: transfer, paid_by: adminUser }]);
    expect(await earnings()).toEqual([{ kind: 'earning', amount_sen: 18000, payout_id: payouts![0].id }]);
    const { data: unpaid } = await db.from('host_ledger').select('amount_sen').eq('host_id', hostId).is('payout_id', null);
    expect((unpaid ?? []).reduce((sum, entry) => sum + (entry.amount_sen as number), 0)).toBe(0);
    await host.goto('/host/earnings');
    await expect(host.getByTestId('earnings-balance')).toHaveText('RM0');
    await expect(host.getByTestId(`host-payout-${payouts![0].id}`)).toContainText('RM180');
  });
});
