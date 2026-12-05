import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { bookingStatusKey, computeBookingState, driverDetailsComplete, missingDocuments, requestState, timeLeft } from '@/lib/booking-state';
import { agreementIsCurrent, agreementMoneyValues, agreementPlaceValues, chooseTemplate, detailsHash, normalizeTemplateText, renderTemplate, type Loaded } from '@/lib/agreements';
import { driverEditable, licenceCovers } from '@/lib/drivers';
import { BOOKINGLESS_TEMPLATES, renderEmail, type EmailTemplate } from '@/lib/email/templates';
import { daysUntil, remindablePapers, EXPIRY_REMINDER_DAYS } from '@/lib/host/expiry';
import { fmt } from '@/lib/i18n/config';
import { en } from '@/lib/i18n/en';
import { ms } from '@/lib/i18n/ms';
import { formatRM, parseRM } from '@/lib/money';
import { renderAgreementPdf } from '@/lib/pdf';
import { retentionReason, type RetentionDriver } from '@/lib/retention';
import { sniffFile } from '@/lib/storage';
import { DATE_CHANGE_MESSAGE, DATE_CHANGE_REASON_MAX, DATE_CHANGE_REASON_MIN, dateChangeRefusal, sameRentalDays } from '@/lib/date-change-rules';
import { formatDateTime, klDateKey, parseKlLocal, rentalDays, toKlLocal } from '@/lib/time';
import { parseRange, type Booking, type DocumentRow, type Driver, type Settings } from '@/lib/types';

function shape(value: unknown, path = ''): string[] {
  if (typeof value === 'string') return [path];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => shape(child, path ? `${path}.${key}` : key));
}
function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return Object.values(value as Record<string, unknown>).flatMap(leaves);
}
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('translations', () => {
  it('has the same keys in Bahasa Melayu and English', () => {
    expect(shape(en)).toEqual(shape(ms));
  });

  it('has no empty strings and matching placeholders', () => {
    const bm = leaves(ms);
    const eng = leaves(en);
    const keys = shape(ms);
    bm.forEach((text, i) => {
      expect(text.trim(), keys[i]).not.toBe('');
      expect(eng[i].trim(), keys[i]).not.toBe('');
      expect(placeholders(eng[i]), keys[i]).toEqual(placeholders(text));
    });
  });

  it('uses the agreed launch copy', () => {
    expect(`${ms.home.heroLine1} ${ms.home.heroLine2}`).toBe('Nak ke mana kali ni?');
    expect(`${en.home.heroLine1} ${en.home.heroLine2}`).toBe('Where to this time?');
    expect(ms.home.heroBody).toBe('Balik kampung atau jalan-jalan dengan keluarga? Ambil kereta di Bangi, jom gerak.');
    expect([ms.home.checkDates, en.home.checkDates]).toEqual(['Semak tarikh', 'Check dates']);
    expect([ms.nav.myBookings, en.nav.myBookings]).toEqual(['Tempahan saya', 'My bookings']);
    expect([ms.home.planned, en.home.planned]).toEqual(['Dalam perancangan', 'Planned addition']);
  });

  it('fills placeholders', () => {
    expect(fmt('Sewa {days} hari × {rate}', { days: 2, rate: 'RM350' })).toBe('Sewa 2 hari × RM350');
  });
});

describe('time and money', () => {
  it('treats datetime-local values as Kuala Lumpur time', () => {
    const date = parseKlLocal('2031-01-03T10:00');
    expect(date?.toISOString()).toBe('2031-01-03T02:00:00.000Z');
    expect(toKlLocal(date!)).toBe('2031-01-03T10:00');
    expect(klDateKey('2031-01-03T17:30:00Z')).toBe('2031-01-04');
    expect(parseKlLocal('not-a-date')).toBeNull();
    expect(formatDateTime(date!, 'en')).toMatch(/3 Jan 2031/);
  });

  it('rounds a partial day up (Fri 10am to Sun 10am = 2, Sun 11am = 3)', () => {
    const fri = parseKlLocal('2031-01-03T10:00')!;
    expect(rentalDays(fri, parseKlLocal('2031-01-05T10:00')!)).toBe(2);
    expect(rentalDays(fri, parseKlLocal('2031-01-05T11:00')!)).toBe(3);
    expect(rentalDays(fri, parseKlLocal('2031-01-03T12:00')!)).toBe(1);
  });

  it('formats and parses ringgit as integer sen', () => {
    expect(formatRM(35000)).toBe('RM350');
    expect(formatRM(105050)).toBe('RM1,050.50');
    expect(parseRM('350')).toBe(35000);
    expect(parseRM('RM 1,050.5')).toBe(105050);
    expect(parseRM('12.345')).toBeNull();
    expect(parseRM('-5')).toBeNull();
  });

  it('parses Postgres ranges', () => {
    const { start, end } = parseRange('["2031-01-03 02:00:00+00","2031-01-05 04:00:00+00")');
    expect(start.toISOString()).toBe('2031-01-03T02:00:00.000Z');
    expect(end.toISOString()).toBe('2031-01-05T04:00:00.000Z');
  });
});

const booking = (over: Partial<Booking> = {}): Booking => ({
  id: 'b1',
  reference: 'BCR-TEST22',
  renter_id: 'u1',
  customer_name: 'Aina Binti Ali',
  customer_email: 'aina@example.test',
  customer_phone: '0123456789',
  locale: 'ms',
  source: 'online',
  model_id: 'm1',
  vehicle_id: 'v1',
  host_id: 'h1',
  starts_at: '2031-01-03T02:00:00Z',
  ends_at: '2031-01-05T02:00:00Z',
  status: 'confirmed',
  payment_status: 'paid',
  rental_status: 'not_started',
  deposit_status: 'due',
  attention_reason: null,
  days: 2,
  daily_rate_sen: 35000,
  rental_total_sen: 70000,
  deposit_sen: 50000,
  service_fee_pct: 5,
  service_fee_sen: 3500,
  commission_pct: 0,
  commission_sen: 0,
  host_earnings_sen: 70000,
  deposit_online: true,
  total_sen: 123500,
  deposit_release_at: null,
  deposit_hold: false,
  quote: {},
  cancellation_policy: null,
  cancelled_by: null,
  cancellation_outcome: null,
  cancellation_settled_at: null,
  refunded_sen: 0,
  details_version: 1,
  hold_expires_at: null,
  approval_status: 'not_required',
  host_respond_by: null,
  pay_by: null,
  pickup_place: 'host',
  return_place: 'host',
  pickup_address: null,
  pickup_place_id: null,
  pickup_distance_m: null,
  return_address: null,
  return_place_id: null,
  return_distance_m: null,
  pickup_fee_sen: 0,
  return_fee_sen: 0,
  flight_number: null,
  flight_arrives_at: null,
  return_flight_number: null,
  paid_at: '2030-12-20T02:00:00Z',
  cancelled_at: null,
  cancellation_reason: null,
  handover_refused_at: null,
  handover_refused_note: null,
  created_at: '2030-12-20T02:00:00Z',
  updated_at: '2030-12-20T02:00:00Z',
  ...over,
});
const driver = (over: Partial<Driver> = {}): Driver => ({
  id: 'd1',
  owner_id: 'u1',
  is_self: true,
  full_name: 'Aina Binti Ali',
  id_type: 'mykad',
  id_number: '900101-10-1234',
  date_of_birth: '1990-01-01',
  phone: '0123456789',
  address: '1 Jalan Contoh, Bangi',
  licence_number: 'L1234567',
  licence_expiry: '2032-01-01',
  nationality: 'MY',
  licence_country: 'MY',
  permit_waived_at: null,
  permit_waived_by: null,
  permit_waived_reason: null,
  status: 'draft',
  correction_reason: null,
  submitted_at: null,
  reviewed_at: null,
  created_at: '2030-12-20T02:00:00Z',
  updated_at: '2030-12-20T02:00:00Z',
  ...over,
});
const doc = (kind: 'identity' | 'licence', over: Partial<DocumentRow> = {}): DocumentRow => ({
  id: `doc-${kind}`,
  driver_id: 'd1',
  kind,
  variant: 'main',
  storage_path: `u1/d1/${kind}.jpg`,
  mime_type: 'image/jpeg',
  size_bytes: 1000,
  status: 'active',
  created_at: '2030-12-20T02:00:00Z',
  ...over,
});
const bothDocs = [doc('identity'), doc('licence')];
const confirmed = (over: Partial<Booking> = {}) => booking({ status: 'confirmed', payment_status: 'paid', ...over });
const approved = (over: Partial<Driver> = {}) => driver({ status: 'approved', ...over });
const docsFor = (driverId: string) => [doc('identity', { id: `${driverId}-id`, driver_id: driverId }), doc('licence', { id: `${driverId}-lic`, driver_id: driverId })];

describe('next action for the renter', () => {
  const next = (b: Booking, drivers: Driver[], documents: DocumentRow[], agreement: { status: 'pending_signature' | 'signed' } | null = null) =>
    computeBookingState({ booking: b, drivers, documents, agreement });

  it('walks through details, documents, review, signature and pickup in order', () => {
    expect(next(booking(), [driver({ id_number: '' })], []).next).toBe('details');
    expect(next(booking(), [driver()], [doc('identity')]).next).toBe('upload');
    expect(next(booking(), [driver({ status: 'submitted' })], bothDocs).next).toBe('review');
    expect(next(booking(), [driver({ status: 'correction_requested', correction_reason: 'Blurry' })], bothDocs)).toMatchObject({ next: 'correct', driverId: 'd1' });
    expect(next(booking(), [driver({ status: 'approved' })], bothDocs).next).toBe('agreement_pending');
    expect(next(booking(), [driver({ status: 'approved' })], bothDocs, { status: 'pending_signature' }).next).toBe('sign');
    expect(next(booking(), [driver({ status: 'approved' })], bothDocs, { status: 'signed' })).toMatchObject({ next: 'ready', readyForPickup: true });
  });

  it('is only ready for pickup when paid, approved and signed', () => {
    const two = [driver({ status: 'approved' }), driver({ id: 'd2', is_self: false, status: 'submitted' })];
    expect(next(booking(), two, bothDocs, { status: 'signed' }).readyForPickup).toBe(false);
    expect(next(booking({ payment_status: 'needs_attention' }), [driver({ status: 'approved' })], bothDocs, { status: 'signed' })).toMatchObject({
      next: 'payment_attention',
      readyForPickup: false,
    });
    expect(next(booking({ status: 'cancelled' }), [driver({ status: 'approved' })], bothDocs, { status: 'signed' })).toMatchObject({ next: 'cancelled', readyForPickup: false });
  });

  it('reports rental progress and missing pieces', () => {
    expect(next(booking({ rental_status: 'picked_up' }), [driver({ status: 'approved' })], bothDocs, { status: 'signed' }).next).toBe('active');
    expect(next(booking({ rental_status: 'returned' }), [driver({ status: 'approved' })], bothDocs, { status: 'signed' }).next).toBe('completed');
    expect(driverDetailsComplete(driver({ address: '' }))).toBe(false);
    expect(driverDetailsComplete(driver({ is_self: false, address: '' }))).toBe(true);
    expect(missingDocuments(driver(), [doc('identity'), doc('licence', { status: 'superseded' })])).toEqual(['licence']);
  });

  it('asks for the international driving permit only for a licence from outside ASEAN, unless it was waived', () => {
    const permit = doc('licence', { id: 'doc-permit', variant: 'permit' });
    expect(missingDocuments(driver({ licence_country: 'GB' }), bothDocs)).toEqual(['permit']);
    expect(missingDocuments(driver({ licence_country: 'GB' }), [...bothDocs, permit])).toEqual([]);
    // The permit is not the licence itself.
    expect(missingDocuments(driver({ licence_country: 'GB' }), [doc('identity'), permit])).toEqual(['licence']);
    expect(missingDocuments(driver({ licence_country: 'GB', permit_waived_at: '2030-12-21T00:00:00Z' }), bothDocs)).toEqual([]);
    expect(missingDocuments(driver({ nationality: 'MY', licence_country: 'SG' }), bothDocs)).toEqual([]);
    expect(missingDocuments(driver({ licence_country: null }), bothDocs)).toEqual([]);
    expect(next(booking(), [driver({ licence_country: 'GB' })], bothDocs).next).toBe('upload');
  });

  it('asks a draft driver without countries for their details', () => {
    expect(next(booking(), [driver({ id_type: 'passport', nationality: null, licence_country: null })], bothDocs).next).toBe('details');
    // An approved driver from before the countries were asked stays approved.
    expect(next(booking(), [driver({ status: 'approved', id_type: 'passport', nationality: null, licence_country: null })], bothDocs).next).toBe('agreement_pending');
  });

  it("is not ready when an approved driver's licence ends before the return", () => {
    const s = computeBookingState({ booking: confirmed({ ends_at: '2031-01-04T02:00:00Z' }), drivers: [approved({ id: 'd1', licence_expiry: '2031-01-03' })], documents: docsFor('d1'), agreement: { status: 'signed' } });
    expect(s).toMatchObject({ next: 'licence', driverId: 'd1', readyForPickup: false, allApproved: false });
  });

  it('is ready with the same driver when the licence covers the return date', () => {
    const s = computeBookingState({ booking: confirmed({ ends_at: '2031-01-04T02:00:00Z' }), drivers: [approved({ id: 'd1', licence_expiry: '2031-01-04' })], documents: docsFor('d1'), agreement: { status: 'signed' } });
    expect(s).toMatchObject({ next: 'ready', readyForPickup: true });
  });

  it('compares the licence with the return date in Kuala Lumpur time', () => {
    // 20:00 UTC on the 3rd is 04:00 on the 4th in Kuala Lumpur.
    expect(licenceCovers({ licence_expiry: '2031-01-03' }, '2031-01-03T20:00:00Z')).toBe(false);
    expect(licenceCovers({ licence_expiry: '2031-01-04' }, '2031-01-03T20:00:00Z')).toBe(true);
    expect(licenceCovers({ licence_expiry: null }, '2031-01-03T20:00:00Z')).toBe(false);
  });

  it('checks every linked driver, not only the main one', () => {
    const drivers = [approved({ id: 'd1' }), approved({ id: 'd2', is_self: false, licence_expiry: '2031-01-01' })];
    const s = computeBookingState({ booking: confirmed(), drivers, documents: [...docsFor('d1'), ...docsFor('d2')], agreement: { status: 'signed' } });
    expect(s).toMatchObject({ next: 'licence', driverId: 'd2', readyForPickup: false });
  });

  it('lets a driver be edited unless they are on a rental in progress', () => {
    expect(driverEditable(approved({}), false)).toBe(true);
    expect(driverEditable(approved({}), true)).toBe(false);
  });

  it('never lets a driver without an account be edited', () => {
    expect(driverEditable(driver({ owner_id: null, is_self: false }), false)).toBe(false);
  });
});

describe('document retention', () => {
  const now = new Date('2031-06-01T00:00:00Z');
  const days = 30;
  const d = (over: Partial<RetentionDriver> = {}): RetentionDriver => ({ id: 'd1', owner_id: 'u1', licence_expiry: '2035-01-01', last_upload_at: '2031-01-01T00:00:00Z', ...over });
  const link = (driver_id: string, ends_at: string, rental_status = 'returned') => ({ driver_id, ends_at, rental_status });

  it('keeps documents while any booking of the account is in progress or ended recently', () => {
    const old = link('d1', '2031-03-01T00:00:00Z');
    expect(retentionReason(d(), [old], [old], now, days)).toBe('retention_period_elapsed');
    // Another driver of the same account has a booking that ended ten days ago.
    expect(retentionReason(d(), [old], [old, link('d2', '2031-05-22T00:00:00Z')], now, days)).toBeNull();
    expect(retentionReason(d(), [old], [old, link('d2', '2031-03-01T00:00:00Z', 'picked_up')], now, days)).toBeNull();
    expect(retentionReason(d(), [old], [old, link('d2', '2031-07-01T00:00:00Z', 'not_started')], now, days)).toBeNull();
  });

  it('removes an expired licence, but never during a rental in progress', () => {
    const upcoming = link('d1', '2031-07-01T00:00:00Z', 'not_started');
    expect(retentionReason(d({ licence_expiry: '2031-05-31' }), [upcoming], [upcoming], now, days)).toBe('licence_expired');
    const driving = link('d1', '2031-06-02T00:00:00Z', 'picked_up');
    expect(retentionReason(d({ licence_expiry: '2031-05-31' }), [driving], [driving], now, days)).toBeNull();
  });

  it("times a never-booked driver from the later of its newest upload and the account's last rental", () => {
    expect(retentionReason(d({ last_upload_at: '2031-05-20T00:00:00Z' }), [], [link('d2', '2031-01-01T00:00:00Z')], now, days)).toBeNull();
    // Uploaded long ago, but another driver of the account returned a car two days ago.
    expect(retentionReason(d({ last_upload_at: '2031-04-01T00:00:00Z' }), [], [link('d2', '2031-05-30T00:00:00Z')], now, days)).toBeNull();
    expect(retentionReason(d({ last_upload_at: '2031-04-01T00:00:00Z' }), [], [link('d2', '2031-03-01T00:00:00Z')], now, days)).toBe('retention_period_elapsed');
    expect(retentionReason(d({ last_upload_at: '2031-04-01T00:00:00Z' }), [], [], now, days)).toBe('retention_period_elapsed');
  });

  it('restarts the clock when a returning renter uploads again before booking', () => {
    const old = link('d1', '2031-01-10T00:00:00Z');
    expect(retentionReason(d({ last_upload_at: '2031-05-25T00:00:00Z' }), [old], [old], now, days)).toBeNull();
    expect(retentionReason(d({ last_upload_at: '2031-04-25T00:00:00Z' }), [old], [old], now, days)).toBe('retention_period_elapsed');
  });

  it('keeps a driver it knows nothing about', () => {
    expect(retentionReason(d({ last_upload_at: null }), [], [], now, days)).toBeNull();
  });

  it('times a driver with no account by its own bookings', () => {
    const guest = d({ owner_id: null });
    expect(retentionReason(guest, [link('d1', '2031-03-01T00:00:00Z')], [link('d1', '2031-03-01T00:00:00Z')], now, days)).toBe('retention_period_elapsed');
    expect(retentionReason(guest, [link('d1', '2031-05-25T00:00:00Z')], [link('d1', '2031-05-25T00:00:00Z')], now, days)).toBeNull();
  });
});

const settings = {
  display_name: 'Bangi Car Rental',
  company_name: 'Contoh Enterprise',
  verification_deadline_hours: 24,
} as Settings;

describe('emails', () => {
  const templates: EmailTemplate[] = [
    'payment_confirmed', 'payment_attention', 'correction_requested', 'agreement_ready', 'ready_for_pickup', 'request_outcome',
    'booking_cancelled', 'refund_issued', 'admin_booking_paid', 'admin_documents_review', 'admin_payment_attention',
    'admin_request_received', 'admin_agreement_signed', 'host_booking_paid', 'host_booking_cancelled', 'admin_booking_on_unlisted_car',
    'admin_return_problem', 'admin_handover_refused', 'refund_bank_details_needed', 'admin_refund_pending',
    'admin_deposit_release_failed', 'admin_cancellation_unsettled', 'verification_reminder', 'admin_verification_overdue',
  ];
  const data = { driver: 'Aina', reason: 'Gambar lesen kabur', kind: 'cancellation', status: 'approved', response: 'OK', amount_sen: 20000 };

  it.each(['ms', 'en'] as const)('renders every template in %s with the reference and no unfilled placeholders', (locale) => {
    for (const template of templates) {
      const email = renderEmail(template, { booking: booking(), modelName: 'Nissan Serena', settings, locale, data, appUrl: 'https://bangicarrental.my' });
      expect(email.subject, template).toContain('BCR-TEST22');
      expect(email.html + email.text, template).not.toMatch(/\{\w+\}|undefined/);
      expect(email.text.length, template).toBeGreaterThan(40);
    }
  });

  it.each(['ms', 'en'] as const)('asks the renter in %s for bank details for a refund by transfer, naming the amount and what it is for', (locale) => {
    const email = renderEmail('refund_bank_details_needed', {
      booking: booking(), modelName: 'Nissan Serena', settings, locale, data: { amount_sen: 20000, purpose: 'deposit' }, appUrl: 'https://x.test',
    });
    expect(email.subject).toContain(locale === 'ms' ? 'Butiran bank' : 'Bank details');
    expect(email.text).toContain('RM200');
    expect(email.text).toContain('deposit');
    expect(email.html).toContain('https://x.test/account/bank');
  });

  it('names the failed settlement steps in both languages in the unsettled cancellation alert', () => {
    const email = renderEmail('admin_cancellation_unsettled', {
      booking: booking(), modelName: 'Nissan Serena', settings, locale: 'ms', data: { steps: ['rental', 'deposit'] }, appUrl: 'https://x.test',
    });
    expect(email.subject).toContain('Cancellation not settled');
    expect(email.text).toContain('Bayaran balik sewa / Rental refund, Pemulangan deposit / Deposit return');
    expect(email.text).toContain('by hand');
  });

  it('says a refund the payment provider refused is not tried again and must be paid by hand, in both languages', () => {
    const unsettled = (data: Record<string, unknown>) =>
      renderEmail('admin_cancellation_unsettled', { booking: booking(), modelName: 'Nissan Serena', settings, locale: 'ms', data, appUrl: 'https://x.test' });
    const refused = unsettled({ steps: ['rental'], refunds_failed: ['rental'] });
    expect(refused.text).toContain('bayaran balik gagal di pihak penyedia pembayaran (Bayaran balik sewa / Rental refund)');
    expect(refused.text).toContain('the refund failed at the payment provider');
    expect(refused.text).toContain('A failed refund is not tried again: it must be paid by hand with the Refund form');
    expect(refused.text).toContain('dibayar secara manual dengan borang Bayaran balik');
    expect(refused.text).not.toContain('every minute');
    expect(refused.text).not.toContain('setiap minit');
    // With another step that did fail on its own, that one is said to be tried again.
    const mixed = unsettled({ steps: ['rental', 'deposit'], refunds_failed: ['rental'] });
    expect(mixed.text).toContain('The other failed steps are tried again every minute.');
    expect(mixed.text).toContain('Bayaran balik sewa / Rental refund, Pemulangan deposit / Deposit return');
  });

  describe('the booking cancelled email', () => {
    const refund = { rental_sen: 12000, service_fee_sen: 0, deposit_sen: 30000, total_sen: 42000 };
    const cancelled = (locale: 'ms' | 'en', data: Record<string, unknown>) =>
      renderEmail('booking_cancelled', { booking: booking(), modelName: 'Nissan Serena', settings, locale, data, appUrl: 'https://x.test' });

    it.each([
      ['ms', 'Bayaran balik sewa: RM120', 'Bayaran balik deposit: RM300', 'Jumlah bayaran balik: RM420', 'dikembalikan ke kad', 'sebanyak 50%'],
      ['en', 'Rental refund: RM120', 'Deposit refund: RM300', 'Total refund: RM420', 'goes back to the card', 'refunded at 50%'],
    ] as const)('lists what is refunded and says it goes back to the card (%s)', (locale, rental, deposit, total, card, partial) => {
      const email = cancelled(locale, { by: 'renter', reason: 'Dibatalkan oleh penyewa', outcome: { refundPct: 50 }, refund, method: 'card' });
      for (const text of [rental, deposit, total, card, partial]) expect(email.text).toContain(text);
      // A line that gives nothing back is left out, and a card refund never asks for bank details.
      expect(email.text).not.toMatch(/Caj perkhidmatan: |Service fee refund/);
      expect(email.html).not.toContain('/account/bank');
      // The renter's own reason is not a note from the owner.
      expect(email.text).not.toContain('Dibatalkan oleh penyewa');
    });

    it.each([
      ['ms', 'pindahan bank'],
      ['en', 'by bank transfer'],
    ] as const)('says a refund by bank transfer needs bank details and links to where to add them (%s)', (locale, transfer) => {
      const email = cancelled(locale, { by: 'host', reason: 'Kereta rosak', outcome: { refundPct: 100 }, refund: { ...refund, rental_sen: 24000, service_fee_sen: 1200, total_sen: 55200 }, method: 'transfer' });
      expect(email.text).toContain(transfer);
      expect(email.html).toContain('https://x.test/account/bank');
      expect(email.text).toContain('RM552');
      // A full refund is no partial refund, and an owner's reason is shown.
      expect(email.text).not.toMatch(/50%|sebanyak/);
      expect(email.text).toContain('Kereta rosak');
    });

    it.each([
      ['ms', 'Bayaran balik sewa: RM150', 'Bayaran balik penghantaran dan pengambilan: RM79.50', 'Jumlah bayaran balik: RM429.50'],
      ['en', 'Rental refund: RM150', 'Delivery and collection refund: RM79.50', 'Total refund: RM429.50'],
    ] as const)('shows the delivery fees on their own line, apart from the rental refunded under the rule (%s)', (locale, rental, delivery, total) => {
      // Review Focus 3: RM300 rental, KLIA pickup RM50 and address return RM29.50, Moderate, two days ahead.
      const email = renderEmail('booking_cancelled', {
        booking: booking({ rental_total_sen: 30000, pickup_fee_sen: 5000, return_fee_sen: 2950 }), modelName: 'Nissan Serena', settings, locale, appUrl: 'https://x.test',
        data: {
          by: 'renter', method: 'card',
          outcome: { refundPct: 50, rentalRefundSen: 15000, deliveryRefundSen: 7950 },
          refund: { rental_sen: 22950, service_fee_sen: 0, deposit_sen: 20000, total_sen: 42950 },
        },
      });
      for (const text of [rental, delivery, total]) expect(email.text).toContain(text);
      expect(email.text).not.toContain('RM229.50');
    });

    it('has no delivery line for a booking without delivery fees, or an outcome stored before them', () => {
      for (const outcome of [{ refundPct: 50, deliveryRefundSen: 0 }, { refundPct: 50 }]) {
        const email = cancelled('en', { by: 'renter', outcome, refund, method: 'card' });
        expect(email.text).toContain('Rental refund: RM120');
        expect(email.text).not.toContain('Delivery and collection refund');
      }
    });

    it('says no refund is due when nothing goes back, and still renders an older queued email without the refund', () => {
      const none = cancelled('en', { by: 'renter', refund: { rental_sen: 0, service_fee_sen: 0, deposit_sen: 0, total_sen: 0 }, method: 'card' });
      expect(none.text).toContain('No refund is due');
      expect(none.text).not.toContain('Total refund');
      expect(cancelled('en', { reason: 'Old' }).text).toContain('Your booking has been cancelled.');
    });
  });

  describe('the host booking cancelled email', () => {
    const hostMail = (locale: 'ms' | 'en', data: Record<string, unknown>) =>
      renderEmail('host_booking_cancelled', { booking: booking(), modelName: 'Nissan Serena', settings, locale, data, appUrl: 'https://x.test' });

    it.each([
      ['renter', 'The renter cancelled this booking.'],
      ['deadline', 'did not finish verification by the deadline'],
      ['admin_policy', 'cancelled by the admin'],
      ['admin_full', 'cancelled by the admin'],
      ['host', 'You cancelled this booking.'],
      ['no_show', 'did not come for the car'],
      ['expired_papers', 'road tax or insurance'],
    ])('says who cancelled when it was %s', (by, sentence) => {
      expect(hostMail('en', { by, host_earning_sen: 0, host_penalty_sen: 0 }).text).toContain(sentence);
    });

    it('shows what the host earns and any penalty, in both languages', () => {
      const en_ = hostMail('en', { by: 'renter', host_earning_sen: 9000, host_penalty_sen: 0 });
      expect(en_.text).toContain('What you earn from it: RM90');
      expect(en_.text).not.toContain('penalty');
      const ms_ = hostMail('ms', { by: 'host', host_earning_sen: 0, host_penalty_sen: 5000 });
      expect(ms_.text).toContain('Penalti pembatalan: RM50');
      expect(ms_.text).toContain('Anda membatalkan tempahan ini.');
      expect(ms_.text).not.toContain('Pendapatan anda');
    });

    it.each([
      ['ms', 'Penyewa membatalkan', 'Pendapatan anda', 'Penalti pembatalan'],
      ['en', 'The renter cancelled this booking.', 'What you earn', 'penalty'],
    ] as const)('tells the business’s host who cancelled, with no earning or penalty lines (%s)', (locale, who, earning, penalty) => {
      const mail = hostMail(locale, { by: 'renter', host_is_business: true });
      expect(mail.text).toContain(who);
      expect(mail.text).not.toContain(earning);
      expect(mail.text).not.toContain(penalty);
      expect(mail.text).not.toContain('RM');
      // Even an email that carried amounts for the business shows none of them.
      expect(hostMail(locale, { by: 'renter', host_is_business: true, host_earning_sen: 9000, host_penalty_sen: 5000 }).text).not.toContain(earning);
    });

    it.each([
      ['ms', 'Pendapatan anda daripadanya: RM90'],
      ['en', 'What you earn from it: RM90'],
    ] as const)('shows a community host the earning lines (%s)', (locale, line) => {
      expect(hostMail(locale, { by: 'renter', host_earning_sen: 9000, host_penalty_sen: 0 }).text).toContain(line);
    });
  });

  describe('the refund issued email', () => {
    const issued = (locale: 'ms' | 'en', data: Record<string, unknown>) =>
      renderEmail('refund_issued', { booking: booking(), modelName: 'Nissan Serena', settings, locale, data: { amount_sen: 20000, reason: 'Dibatalkan', ...data }, appUrl: 'https://x.test' });

    it.each([
      ['ms', 'deposit', 'untuk deposit', 'kaedah bayaran asal'],
      ['ms', 'service_fee', 'untuk caj perkhidmatan', 'kaedah bayaran asal'],
      ['en', 'deposit', 'for the deposit', 'original payment method'],
      ['en', 'rental', 'for the rental', 'original payment method'],
    ] as const)('names what a card refund returned and the original payment method (%s, %s)', (locale, purpose, named, original) => {
      const email = issued(locale, { purpose });
      expect(email.text).toContain(named);
      expect(email.text).toContain(original);
      expect(email.text).not.toContain(locale === 'ms' ? 'pindahan bank' : 'bank transfer');
      expect(email.text).not.toMatch(/\{\w+\}|undefined/);
    });

    it.each([
      ['ms', 'deposit', 'untuk deposit', 'melalui pindahan bank ke akaun bank anda', 'Rujukan pindahan: TRF-<9>'],
      ['ms', 'rental', 'untuk sewa', 'melalui pindahan bank ke akaun bank anda', 'Rujukan pindahan: TRF-<9>'],
      ['en', 'service_fee', 'for the service fee', 'by bank transfer to your bank account', 'Transfer reference: TRF-<9>'],
      ['en', 'deposit', 'for the deposit', 'by bank transfer to your bank account', 'Transfer reference: TRF-<9>'],
    ] as const)('says a refund paid by bank transfer went to the renter’s bank account, with the reference (%s, %s)', (locale, purpose, named, paidBy, reference) => {
      const email = issued(locale, { purpose, transfer_reference: 'TRF-<9>' });
      expect(email.text).toContain(named);
      expect(email.text).toContain(paidBy);
      expect(email.text).toContain(reference);
      expect(email.text).not.toContain(locale === 'ms' ? 'kaedah bayaran asal' : 'original payment method');
      expect(email.html).toContain('TRF-&lt;9&gt;');
    });

    it('treats an old email with no purpose as a rental refund', () => {
      expect(issued('en', {}).text).toContain('for the rental');
    });

    it.each([
      ['ms', 'untuk sewa dan penghantaran'],
      ['en', 'for the rental and delivery'],
    ] as const)('names a rental refund of a booking with delivery fees as the rental and delivery (%s)', (locale, named) => {
      const delivered = booking({ pickup_fee_sen: 5000, return_fee_sen: 0 });
      const args = { booking: delivered, modelName: 'Nissan Serena', settings, locale, appUrl: 'https://x.test', data: { amount_sen: 20000, purpose: 'rental', reason: 'x' } };
      expect(renderEmail('refund_issued', args).text).toContain(named);
      expect(renderEmail('refund_bank_details_needed', args).text).toContain(named);
      expect(renderEmail('admin_refund_pending', { ...args, locale: 'ms' }).text).toContain('Sewa dan penghantaran / Rental and delivery');
      // A deposit refund of the same booking is still the deposit.
      expect(renderEmail('refund_issued', { ...args, data: { ...args.data, purpose: 'deposit' } }).text).toContain(locale === 'ms' ? 'untuk deposit' : 'for the deposit');
    });
  });

  it('tells the admin a refund is waiting for a bank transfer, with its amount, purpose and reason', () => {
    const email = renderEmail('admin_refund_pending', {
      booking: booking(), modelName: 'Nissan Serena', settings, locale: 'ms',
      data: { amount_sen: 1200, purpose: 'service_fee', reason: 'Dibatalkan <awal>' }, appUrl: 'https://x.test',
    });
    expect(email.subject).toContain('Refund waiting for a bank transfer');
    expect(email.text).toContain('RM12');
    expect(email.text).toContain('Caj perkhidmatan / Service fee');
    expect(email.html).toContain('Dibatalkan &lt;awal&gt;');
    expect(email.html).toContain('https://x.test/admin/bookings/b1');
  });

  it('tells the admin in Malay and English that a deposit could not be returned and is held, with the reference and the error code only', () => {
    const email = renderEmail('admin_deposit_release_failed', {
      booking: booking(), modelName: 'Nissan Serena', settings, locale: 'en', data: { code: 'EXCEEDS_PAID' }, appUrl: 'https://x.test',
    });
    expect(email.subject).toContain('Deposit tidak dapat dipulangkan');
    expect(email.subject).toContain('Deposit could not be returned');
    expect(email.subject).toContain('BCR-TEST22');
    expect(email.text).toContain('EXCEEDS_PAID');
    expect(email.text).toContain('ditahan');
    expect(email.text).toContain('held');
    expect(email.html).toContain('https://x.test/admin/bookings/b1');
    // Nothing about the renter's bank account.
    expect(email.text).not.toMatch(/akaun bank|account number|account_no/i);
  });

  it("puts the host's note in the return-problem and cannot-hand-over alerts, escaped", () => {
    for (const template of ['admin_return_problem', 'admin_handover_refused'] as const) {
      const email = renderEmail(template, { booking: booking(), modelName: 'Nissan Serena', settings, locale: 'ms', data: { note: 'Calar <b>besar</b>' }, appUrl: 'https://x.test' });
      expect(email.text, template).toContain('Calar <b>besar</b>');
      expect(email.html, template).toContain('Calar &lt;b&gt;besar&lt;/b&gt;');
      expect(email.html, template).toContain('https://x.test/admin/bookings/b1');
    }
  });

  it.each(['host_booking_paid', 'admin_booking_on_unlisted_car'] as const)('renders %s with a subject in both languages', (template) => {
    const args = { booking: booking(), modelName: 'Nissan Serena', settings, data: { listing_status: 'paused', host_status: 'approved' }, appUrl: 'https://x.test' };
    for (const locale of ['ms', 'en'] as const) {
      expect(renderEmail(template, { ...args, locale }).subject.trim(), `${template} ${locale}`).not.toBe('');
    }
  });

  it("names the host's car by its registration number as well as its type, and only in the host's emails", () => {
    const args = { booking: booking(), modelName: 'Nissan Serena', registrationNo: 'WXY 1234', settings, appUrl: 'https://x.test' };
    for (const locale of ['ms', 'en'] as const) {
      for (const template of ['host_booking_paid', 'host_booking_cancelled', 'host_request_received', 'host_request_lapsed', 'host_date_change_requested'] as const) {
        expect(renderEmail(template, { ...args, locale, data: {} }).text, template).toContain('Nissan Serena · WXY 1234');
      }
      expect(renderEmail('payment_confirmed', { ...args, locale, data: {} }).text).not.toContain('WXY 1234');
    }
    // A car with no registration number on record is named by its type.
    expect(renderEmail('host_booking_paid', { ...args, registrationNo: '', locale: 'en', data: {} }).text).toContain('Nissan Serena');
  });

  it('sends the host to their own booking page and keeps the renter out of the host email', () => {
    const email = renderEmail('host_booking_paid', {
      booking: booking({ customer_name: 'Aina Binti Ali', customer_email: 'aina@example.test' }), modelName: 'Nissan Serena', settings, locale: 'en', data: {}, appUrl: 'https://x.test',
    });
    expect(email.html).toContain('https://x.test/host/bookings/b1');
    expect(email.html + email.text).not.toMatch(/Aina|aina@example/);
    expect(email.text).toContain('BCR-TEST22');
  });

  it('links back to the dashboard, never attaches documents, and escapes input', () => {
    const email = renderEmail('correction_requested', {
      booking: booking(), modelName: 'Nissan Serena', settings, locale: 'en',
      data: { driver: 'Aina', reason: '<script>alert(1)</script>' }, appUrl: 'https://bangicarrental.my',
    });
    expect(email.html).toContain('https://bangicarrental.my/bookings/b1');
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
  });

  it.each(['ms', 'en'] as const)('renders the driver emails in %s without a booking, linking to the driver', (locale) => {
    const args = { booking: null, modelName: '', settings, locale, data: { driver: 'Aina', driver_id: 'd1', reason: 'Gambar lesen kabur' }, appUrl: 'https://x.test' };
    const links = { correction_requested: 'https://x.test/account/drivers/d1', driver_approved: 'https://x.test/account/drivers', admin_documents_review: 'https://x.test/admin/review/d1' };
    for (const [template, link] of Object.entries(links) as [EmailTemplate, string][]) {
      const email = renderEmail(template, args);
      expect(email.subject, template).toContain('Aina');
      expect(email.html, template).toContain(link);
      expect(email.html + email.text, template).not.toMatch(/\{\w+\}|undefined|BCR-/);
    }
    expect(renderEmail('driver_approved', args).subject).toContain(locale === 'ms' ? 'Pemandu diluluskan' : 'Driver approved');
    expect(renderEmail('correction_requested', args).text).toContain('Gambar lesen kabur');
  });

  it('renders host emails without a booking, in both languages', () => {
    for (const locale of ['ms', 'en'] as const) {
      const mail = renderEmail('host_approved', { booking: null, modelName: '', settings, locale, data: { name: 'Aina' }, appUrl: 'https://x.test' });
      expect(mail.subject).not.toBe('');
      expect(mail.text).toContain('https://x.test/host');
    }
  });

  it.each(['ms', 'en'] as const)('renders every host email in %s with its link, the note and no unfilled placeholders', (locale) => {
    const args = { booking: null, modelName: '', settings, locale, data: { name: 'Aina', host_id: 'h1', note: 'Alamat tidak jelas' }, appUrl: 'https://x.test' };
    const links = {
      admin_host_applied: 'https://x.test/admin/hosts/h1',
      host_approved: 'https://x.test/host',
      host_rejected: 'https://x.test/host/apply',
      host_suspended: 'https://x.test/host/apply',
    } as const;
    for (const [template, link] of Object.entries(links) as [EmailTemplate, string][]) {
      const email = renderEmail(template, args);
      expect(email.subject.trim(), template).not.toBe('');
      expect(email.html, template).toContain(link);
      expect(email.html + email.text, template).not.toMatch(/\{\w+\}|undefined|BCR-/);
    }
    expect(renderEmail('host_rejected', args).text).toContain('Alamat tidak jelas');
    expect(renderEmail('host_suspended', args).text).toContain('Alamat tidak jelas');
    expect(renderEmail('admin_host_applied', args).text).toContain('Aina');
  });

  it.each(['ms', 'en'] as const)('renders the payout email in %s without a booking, with the amount, the reference and the earnings link', (locale) => {
    expect(BOOKINGLESS_TEMPLATES.has('host_payout_sent')).toBe(true);
    const email = renderEmail('host_payout_sent', {
      booking: null, modelName: '', settings, locale, data: { name: 'Aina', amount_sen: 1660050, reference: 'TRF-123' }, appUrl: 'https://x.test',
    });
    expect(email.subject).toContain('RM16,600.50');
    expect(email.html).toContain('https://x.test/host/earnings');
    expect(email.text).toContain('TRF-123');
    expect(email.text).toContain('Aina');
    expect(email.html + email.text).not.toMatch(/\{\w+\}|undefined|BCR-/);
  });

  it.each(['ms', 'en'] as const)('renders the repeat host cancellation alert in %s without a booking, with the host, the count and a link to the host', (locale) => {
    expect(BOOKINGLESS_TEMPLATES.has('admin_host_cancellations')).toBe(true);
    const email = renderEmail('admin_host_cancellations', {
      booking: null, modelName: '', settings, locale, data: { name: 'Zainab', host_id: 'h1', count: 3, days: 90 }, appUrl: 'https://x.test',
    });
    expect(email.subject).toContain('Zainab');
    expect(email.html).toContain('https://x.test/admin/hosts/h1');
    expect(email.text).toContain('3');
    expect(email.text).toContain('90');
    expect(email.html + email.text).not.toMatch(/\{\w+\}|undefined|BCR-/);
  });

  it.each(['ms', 'en'] as const)('renders the listing emails in %s with the car, its link and the reason', (locale) => {
    const args = { booking: null, modelName: '', settings, locale, data: { name: 'Aina', car: 'Perodua Myvi · WXY 1234', vehicle_id: 'v1', note: 'Gambar kabur' }, appUrl: 'https://x.test' };
    const links = {
      admin_listing_submitted: 'https://x.test/admin/listings/v1',
      listing_approved: 'https://x.test/host/cars/v1',
      listing_rejected: 'https://x.test/host/cars/v1',
      listing_suspended: 'https://x.test/host/cars/v1',
    } as const;
    for (const [template, link] of Object.entries(links) as [EmailTemplate, string][]) {
      expect(BOOKINGLESS_TEMPLATES.has(template), template).toBe(true);
      const email = renderEmail(template, args);
      expect(email.subject, template).toContain('Perodua Myvi');
      expect(email.html, template).toContain(link);
      expect(email.html + email.text, template).not.toMatch(/\{\w+\}|undefined|BCR-/);
    }
    expect(renderEmail('listing_rejected', args).text).toContain('Gambar kabur');
    expect(renderEmail('listing_suspended', args).text).toContain('Gambar kabur');
    expect(renderEmail('listing_suspended', args).subject).toContain(locale === 'ms' ? 'digantung' : 'suspended');
    expect(renderEmail('listing_approved', args).text).toContain('Aina');
  });

  it.each(['ms', 'en'] as const)('renders the unreviewed listing change alert in %s with what changed and the car\'s link', (locale) => {
    expect(BOOKINGLESS_TEMPLATES.has('admin_listing_changed')).toBe(true);
    const email = renderEmail('admin_listing_changed', {
      booking: null, modelName: '', settings, locale,
      data: { name: 'Aina', car: 'Perodua Myvi · WXY 1234', vehicle_id: 'v1', changes: ['photos', 'description_en', 'bogus'] },
      appUrl: 'https://x.test',
    });
    expect(email.subject).toContain('Perodua Myvi · WXY 1234');
    expect(email.html).toContain('https://x.test/admin/listings/v1');
    expect(email.text).toContain('Gambar / Photos');
    expect(email.text).toContain('Penerangan (BI) / Description (English)');
    expect(email.text).not.toContain('Description (Malay)');
    expect(email.text).not.toContain('bogus');
    expect(email.html + email.text).not.toMatch(/\{\w+\}|undefined|BCR-/);
  });

  it('lists the rental, the service fee, the deposit and the total paid in the payment emails, in both languages', () => {
    const args = { booking: booking(), modelName: 'Nissan Serena', settings, data: {}, appUrl: 'https://x.test' };
    const ms = renderEmail('payment_confirmed', { ...args, locale: 'ms' }).text;
    expect(ms).toContain('Sewa: RM700');
    expect(ms).toContain('Caj perkhidmatan (5%): RM35');
    expect(ms).toContain('Deposit boleh dipulangkan: RM500');
    expect(ms).toContain('Jumlah dibayar: RM1,235');
    expect(ms).not.toContain('semasa ambil kereta');
    const en = renderEmail('payment_confirmed', { ...args, locale: 'en' }).text;
    expect(en).toContain('Rental: RM700');
    expect(en).toContain('Service fee (5%): RM35');
    expect(en).toContain('Refundable deposit: RM500');
    expect(en).toContain('Total paid: RM1,235');
    expect(en).not.toContain('when you collect the car');
    const admin = renderEmail('admin_booking_paid', { ...args, locale: 'ms' }).text;
    for (const line of ['Sewa / Rental: RM700', 'Caj perkhidmatan / Service fee (5%): RM35', 'Deposit / Deposit: RM500', 'Jumlah dibayar / Total paid: RM1,235']) {
      expect(admin).toContain(line);
    }
    expect(admin).toContain('RM1,235');
  });

  describe('the verification deadline in emails', () => {
    // Pickup 3 Jan 2031 10:00 Kuala Lumpur; the setting gives 24 hours, so the normal deadline is 2 Jan 10:00.
    const args = (over: Partial<Booking> = {}) => ({ booking: booking(over), modelName: 'Nissan Serena', settings, appUrl: 'https://x.test' });

    it.each([
      ['ms', 'Lengkapkan tempahan anda sebelum', 'dibatalkan secara automatik', 'peraturan pembatalan kereta'],
      ['en', 'Finish your booking before', 'cancelled automatically', 'cancellation rule'],
    ] as const)('reminds the renter of the deadline and what happens when it is missed (%s)', (locale, subject, consequence, rule) => {
      const email = renderEmail('verification_reminder', { ...args(), locale, data: { deadline: '2031-01-02T02:00:00Z' } });
      expect(email.subject).toContain(subject);
      expect(email.subject).toContain('BCR-TEST22');
      expect(email.text).toContain(consequence);
      expect(email.text).toContain(rule);
      // The deadline is shown in Kuala Lumpur time: 02:00 UTC is 10:00 there.
      expect(email.text).toContain('2 Jan 2031, 10:00');
      expect(email.html).toContain('https://x.test/bookings/b1');
    });

    it('works the deadline out from the booking when an older reminder carries none', () => {
      const email = renderEmail('verification_reminder', { ...args(), locale: 'en', data: {} });
      expect(email.text).toContain('Thu, 2 Jan 2031, 10:00 am');
    });

    it('tells the admin a booking waiting on them is past its deadline and was not cancelled, in both languages', () => {
      const email = renderEmail('admin_verification_overdue', { ...args(), locale: 'ms', data: { deadline: '2031-01-02T02:00:00Z' } });
      expect(email.subject).toBe('Pengesahan tertunggak / Verification overdue · BCR-TEST22');
      expect(email.text).toContain('Tempahan tidak dibatalkan');
      expect(email.text).toContain('The booking was not cancelled');
      expect(email.html).toContain('https://x.test/admin/bookings/b1');
    });

    it('gives the payment email the deadline the scheduled task will enforce: 3 hours from a late payment', () => {
      // Paid at 21:00 Kuala Lumpur on 2 Jan, 13 hours before pickup: the normal deadline (2 Jan 10:00) is already past.
      const late = renderEmail('payment_confirmed', { ...args({ paid_at: '2031-01-02T13:00:00Z' }), locale: 'en', data: {} }).text;
      expect(late).toContain('sign the rental agreement by Fri, 3 Jan 2031, 12:00 am');
      const early = renderEmail('payment_confirmed', { ...args(), locale: 'en', data: {} }).text;
      expect(early).toContain('sign the rental agreement by Thu, 2 Jan 2031, 10:00 am');
    });

    it.each([
      ['ms', 'deadline', 'tarikh akhir'],
      ['en', 'deadline', 'by the deadline'],
      ['ms', 'expired_papers', 'dipulangkan sepenuhnya'],
      ['en', 'expired_papers', 'refunded in full'],
    ] as const)('says in the renter’s cancellation email why a booking cancelled for %2$s was cancelled (%1$s)', (locale, by, sentence) => {
      const reason = 'Sebab ditulis oleh sistem / Reason written by the system';
      const email = renderEmail('booking_cancelled', { ...args(), locale, data: { by, reason, outcome: { refundPct: 100 }, refund: { rental_sen: 70000, service_fee_sen: 3500, deposit_sen: 50000, total_sen: 123500 }, method: 'card' } });
      expect(email.text).toContain(sentence);
      // The system's own reason is not a note from the owner: neither the label nor the reason is shown.
      expect(email.text).not.toContain(locale === 'ms' ? 'Nota daripada pemilik' : 'Note from the owner');
      expect(email.text).not.toContain(reason);
    });

    it('still shows a real owner’s reason as the owner’s note', () => {
      const email = renderEmail('booking_cancelled', { ...args(), locale: 'en', data: { by: 'host', reason: 'Kereta rosak', outcome: { refundPct: 100 }, refund: { rental_sen: 70000, service_fee_sen: 3500, deposit_sen: 50000, total_sen: 123500 }, method: 'card' } });
      expect(email.text).toContain('Note from the owner');
      expect(email.text).toContain('Kereta rosak');
    });
  });

  it('keeps the old wording for a booking made before the deposit was paid online', () => {
    const old = booking({ deposit_online: false, service_fee_pct: 0, service_fee_sen: 0, total_sen: 70000 });
    const ms = renderEmail('payment_confirmed', { booking: old, modelName: 'Nissan Serena', settings, locale: 'ms', data: {}, appUrl: 'https://x.test' }).text;
    expect(ms).toContain('Deposit keselamatan RM500 (boleh dipulangkan) dibayar semasa ambil kereta.');
    expect(ms).toContain('Jumlah dibayar: RM700');
    expect(ms).not.toContain('Caj perkhidmatan');
    expect(ms).not.toContain('Deposit boleh dipulangkan');
  });

  it('refuses to render a booking email without a booking', () => {
    expect(() => renderEmail('payment_confirmed', { booking: null, modelName: '', settings, locale: 'ms', data: {}, appUrl: 'https://x.test' })).toThrow();
  });

  it('uses the renter language', () => {
    const args = { booking: booking(), modelName: 'Nissan Serena', settings, data: {}, appUrl: 'https://x.test' };
    expect(renderEmail('payment_confirmed', { ...args, locale: 'ms' }).subject).toContain('Tempahan disahkan');
    expect(renderEmail('payment_confirmed', { ...args, locale: 'en' }).subject).toContain('Booking confirmed');
  });
});

describe('uploads and PDF', () => {
  it('identifies files from their bytes, not their names', () => {
    expect(sniffFile(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))?.mime).toBe('image/jpeg');
    expect(sniffFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))?.mime).toBe('image/png');
    expect(sniffFile(new TextEncoder().encode('%PDF-1.7 ....'))?.mime).toBe('application/pdf');
    expect(sniffFile(new TextEncoder().encode('%PDF-1.7 ....'), false)).toBeNull();
    expect(sniffFile(new TextEncoder().encode('<html><script>'))).toBeNull();
    expect(sniffFile(new TextEncoder().encode('MZ executable ..'))).toBeNull();
  });

  it('renders a multi-page signed agreement PDF', async () => {
    const png = Uint8Array.from(
      atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
      (c) => c.charCodeAt(0),
    );
    const body = Array.from({ length: 40 }, (_, i) => `## ${i + 1}. Fasal\nPenyewa bersetuju dengan terma “sewa” ini – termasuk deposit RM500.\n- butiran satu\n- butiran dua`).join('\n\n');
    const bytes = await renderAgreementPdf({
      title: 'Perjanjian Sewa Kenderaan',
      subtitle: 'BCR-TEST22 · Versi 1',
      body,
      signature: { heading: 'Tandatangan Penyewa', image: png, rows: [['Nama', 'Aina Binti Ali'], ['Emel', 'aina@example.test']], footer: 'Ditandatangani secara elektronik.' },
    });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBeGreaterThan(1);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
  });
});

describe('agreement text', () => {
  it('fills the host name into the agreement', () => {
    expect(renderTemplate('Antara {{host_name}} dan {{renter_name}} melalui {{platform_name}}', { host_name: 'Aina Binti Ali', renter_name: 'Tan', platform_name: 'Bangi Car Rental' }))
      .toBe('Antara Aina Binti Ali dan Tan melalui Bangi Car Rental');
  });

  it('keeps template text with LF line endings and no blank lines at either end, as a browser or a CRLF checkout may not', () => {
    expect(normalizeTemplateText('\r\n## 1. Pihak\r\nAntara {{host_name}}\r\n\r\n## 2. Kenderaan\r\n')).toBe('## 1. Pihak\nAntara {{host_name}}\n\n## 2. Kenderaan');
    expect(normalizeTemplateText('## 1.\rLama\n')).toBe('## 1.\nLama');
    expect(normalizeTemplateText('## 1. Sudah bersih\n\nTeks')).toBe('## 1. Sudah bersih\n\nTeks');
  });
});

describe('agreement money', () => {
  const loaded = (b: Booking): Loaded => ({
    booking: b,
    drivers: [{ ...driver({ status: 'approved' }), booking_id: b.id, is_primary: true }] as unknown as Loaded['drivers'],
    host: { legal_name: 'Bangi Enterprise', is_business: true },
    model: {} as Loaded['model'],
    vehicle: { id: 'v1', registration_no: 'ABC 1234' } as Loaded['vehicle'],
  });
  // A booking made before the fees: the deposit is taken in person, no service fee.
  const oldBooking = booking({ deposit_online: false, service_fee_pct: 0, service_fee_sen: 0, total_sen: 70000 });
  // The hash the code produced for this booking before the fees existed (taken from the code at 0af0a6e).
  const HASH_BEFORE_FEES = '3c45bedef7693d78ad0920463faacf8f77a987d6918b1cc7bfcd11f62056e977';

  it('fills the service fee and the total paid into the agreement', () => {
    const values = agreementMoneyValues(booking());
    expect(values).toEqual({ service_fee: 'RM35', total_paid: 'RM1,235' });
    expect(renderTemplate('Yuran: {{service_fee}}; Jumlah: {{total_paid}}', values)).toBe('Yuran: RM35; Jumlah: RM1,235');
  });

  it('shows no service fee and the rental total for a booking made before the fees', () => {
    expect(agreementMoneyValues(oldBooking)).toEqual({ service_fee: 'RM0', total_paid: 'RM700' });
  });

  it('keeps the details hash of a booking made before the fees, so no signed agreement is invalidated', () => {
    expect(detailsHash(loaded(oldBooking))).toBe(HASH_BEFORE_FEES);
    // Fee columns are ignored for such a booking, whatever they hold.
    expect(detailsHash(loaded({ ...oldBooking, service_fee_sen: 999, total_sen: 1 }))).toBe(HASH_BEFORE_FEES);
  });

  it('changes the details hash of an online-deposit booking when its fee or total changes', () => {
    const base = detailsHash(loaded(booking()));
    expect(base).not.toBe(HASH_BEFORE_FEES);
    expect(detailsHash(loaded(booking()))).toBe(base);
    expect(detailsHash(loaded(booking({ service_fee_sen: 3600 })))).not.toBe(base);
    expect(detailsHash(loaded(booking({ total_sen: 123600 })))).not.toBe(base);
  });
});

describe('agreement places', () => {
  const loaded = (b: Booking): Loaded => ({
    booking: b,
    drivers: [{ ...driver({ status: 'approved' }), booking_id: b.id, is_primary: true }] as unknown as Loaded['drivers'],
    host: { legal_name: 'Bangi Enterprise', is_business: true },
    model: {} as Loaded['model'],
    vehicle: { id: 'v1', registration_no: 'ABC 1234' } as Loaded['vehicle'],
  });
  const klia = booking({ pickup_place: 'klia_t1', pickup_fee_sen: 6000, flight_number: 'MH123', flight_arrives_at: '2031-01-03T01:00:00Z' });
  // The hash of a booking at the host both ways, taken from the code before places were in it.
  const HASH_AT_HOST = 'e01c62e0649248e1d11fb7a8c70d1bc54cf72da6fbb09873a44ccc8571d91b93';

  it('fills a KLIA pickup with the terminal and the delivery fees with their sum', () => {
    const values = agreementPlaceValues(klia, 'en');
    expect(values).toEqual({ pickup_place: 'KLIA Terminal 1', return_place: "Host's location", delivery_fees: 'RM60' });
    expect(renderTemplate('Pickup: {{pickup_place}}. Return: {{return_place}}. Delivery: {{delivery_fees}}.', values)).toBe(
      "Pickup: KLIA Terminal 1. Return: Host's location. Delivery: RM60.",
    );
  });

  it('names the host in the agreement language, an address by its address, and no fee as RM0', () => {
    expect(agreementPlaceValues(booking(), 'ms')).toEqual({ pickup_place: 'Lokasi tuan rumah', return_place: 'Lokasi tuan rumah', delivery_fees: 'RM0' });
    const delivered = booking({ pickup_place: 'klia_t2', pickup_fee_sen: 6000, return_place: 'address', return_address: '1 Jalan Mawar, Bangi', return_place_id: 'p1', return_distance_m: 12300, return_fee_sen: 5650 });
    expect(agreementPlaceValues(delivered, 'ms')).toEqual({ pickup_place: 'KLIA Terminal 2', return_place: '1 Jalan Mawar, Bangi', delivery_fees: 'RM116.50' });
  });

  it('keeps the hash of a booking at the host both ways, so no signed agreement is asked to be signed again', () => {
    expect(detailsHash(loaded(booking()))).toBe(HASH_AT_HOST);
  });

  it('changes the hash when a place or a fee changes', () => {
    const base = detailsHash(loaded(klia));
    expect(base).not.toBe(HASH_AT_HOST);
    expect(detailsHash(loaded({ ...klia }))).toBe(base);
    expect(detailsHash(loaded({ ...klia, pickup_fee_sen: 7000 }))).not.toBe(base);
    expect(detailsHash(loaded({ ...klia, return_fee_sen: 100 }))).not.toBe(base);
    expect(detailsHash(loaded({ ...klia, pickup_place: 'klia_t2' }))).not.toBe(base);
    expect(detailsHash(loaded({ ...klia, return_place: 'address', return_address: '1 Jalan Mawar' }))).not.toBe(base);
    expect(detailsHash(loaded({ ...klia, return_place: 'address', return_address: '2 Jalan Mawar' }))).not.toBe(
      detailsHash(loaded({ ...klia, return_place: 'address', return_address: '1 Jalan Mawar' })),
    );
  });
});

describe('which agreement template a booking gets, and when an unsigned agreement is stale', () => {
  const loaded = (b: Booking): Loaded => ({
    booking: b,
    drivers: [{ ...driver({ status: 'approved' }), booking_id: b.id, is_primary: true }] as unknown as Loaded['drivers'],
    host: { legal_name: 'Bangi Enterprise', is_business: true },
    model: {} as Loaded['model'],
    vehicle: { id: 'v1', registration_no: 'ABC 1234' } as Loaded['vehicle'],
  });
  const template = (id: string, locale: 'ms' | 'en', version: number, status: 'published' | 'archived' | 'draft', body: string) => ({ id, locale, version, status, title: 't', body });
  // v1: the deposit at pickup; v2 (published): the deposit paid online, naming {{ total_paid }}.
  const msV1 = template('ms-1', 'ms', 1, 'archived', 'Deposit {{deposit}} dibayar semasa ambil.');
  const msV2 = template('ms-2', 'ms', 2, 'published', 'Jumlah dibayar: {{ total_paid }}.');
  const msV3Draft = template('ms-3', 'ms', 3, 'draft', 'Draf {{deposit}}.');
  const enV2 = template('en-2', 'en', 2, 'published', 'Total paid: {{total_paid}}.');
  const all = [msV1, msV2, msV3Draft, enV2];
  const online = booking();
  const inPerson = booking({ deposit_online: false, service_fee_pct: 0, service_fee_sen: 0, total_sen: 70000 });

  it('gives a booking whose deposit is paid online the published template of its language', () => {
    expect(chooseTemplate(all, online)?.id).toBe('ms-2');
    expect(chooseTemplate(all, { ...online, locale: 'en' })?.id).toBe('en-2');
  });

  it('gives a booking whose deposit is taken in person the newest published or archived template without {{total_paid}}', () => {
    const msV0 = template('ms-0', 'ms', 0, 'archived', 'Lama {{deposit}}.');
    expect(chooseTemplate([msV0, ...all], inPerson)?.id).toBe('ms-1');
    // A draft is never used, whatever it says.
    expect(chooseTemplate([msV2, msV3Draft], inPerson)?.id).toBe('ms-2');
  });

  it('falls back to the published template when every template of the language names {{total_paid}}', () => {
    expect(chooseTemplate([msV2, enV2], inPerson)?.id).toBe('ms-2');
  });

  it('has no template when nothing is published', () => {
    expect(chooseTemplate([msV1, msV3Draft], online)).toBeNull();
  });

  it('treats an unsigned agreement made from another template as stale, so publishing regenerates it', () => {
    const hash = detailsHash(loaded(online));
    expect(agreementIsCurrent(loaded(online), { details_hash: hash, status: 'pending_signature', template_id: 'ms-1' }, msV2)).toBe(false);
    expect(agreementIsCurrent(loaded(online), { details_hash: hash, status: 'pending_signature', template_id: 'ms-2' }, msV2)).toBe(true);
    // An in-person booking keeps an unsigned agreement made from the old text: it is still its template.
    const oldHash = detailsHash(loaded(inPerson));
    expect(agreementIsCurrent(loaded(inPerson), { details_hash: oldHash, status: 'pending_signature', template_id: 'ms-1' }, chooseTemplate(all, inPerson))).toBe(true);
  });

  it('never touches a signed agreement because of a template change', () => {
    const hash = detailsHash(loaded(online));
    expect(agreementIsCurrent(loaded(online), { details_hash: hash, status: 'signed', template_id: 'ms-1' }, msV2)).toBe(true);
  });

  it('still treats changed booking details as stale, signed or not, and keeps an agreement when no template is published', () => {
    expect(agreementIsCurrent(loaded(online), { details_hash: 'other', status: 'signed', template_id: 'ms-2' }, msV2)).toBe(false);
    expect(agreementIsCurrent(loaded(online), { details_hash: detailsHash(loaded(online)), status: 'pending_signature', template_id: 'ms-1' }, null)).toBe(true);
  });
});

describe('document expiry', () => {
  it('counts days to an expiry date in Kuala Lumpur time', () => {
    expect(daysUntil('2027-01-02', new Date('2026-12-03T01:00:00Z'))).toBe(30);
    expect(daysUntil('2026-12-03', new Date('2026-12-03T17:00:00Z'))).toBe(-1);
    expect(daysUntil('2026-12-03', new Date('2026-12-03T15:30:00Z'))).toBe(0);
  });

  const today = new Date('2026-12-03T01:00:00Z');
  it('reminds from 30 days before up to the expiry day, and not before or after', () => {
    expect(EXPIRY_REMINDER_DAYS).toBe(30);
    const papers = (road: string | null, insurance: string | null) => remindablePapers({ road_tax_expiry: road, insurance_expiry: insurance }, today);
    expect(papers('2027-01-02', null)).toEqual([{ kind: 'road_tax', expiry: '2027-01-02', days: 30 }]);
    expect(papers('2027-01-03', null)).toEqual([]);
    expect(papers('2026-12-03', null)).toEqual([{ kind: 'road_tax', expiry: '2026-12-03', days: 0 }]);
    expect(papers('2026-12-02', null)).toEqual([]);
    expect(papers(null, '2026-12-20')).toEqual([{ kind: 'insurance', expiry: '2026-12-20', days: 17 }]);
    expect(papers('2026-12-10', '2026-12-20').map((p) => p.kind)).toEqual(['road_tax', 'insurance']);
    expect(papers(null, null)).toEqual([]);
  });

  it.each(['ms', 'en'] as const)('renders the expiry emails in %s without a booking', (locale) => {
    const data = { name: 'Aina', car: 'Perodua Myvi · WXY 1234', registration_no: 'WXY 1234', paper: 'insurance', expiry: '2027-01-02', days: 30, vehicle_id: 'v1' };
    const args = { booking: null, modelName: '', settings, locale, data, appUrl: 'https://x.test' };
    const links = { host_document_expiring: 'https://x.test/host/cars/v1', admin_listing_expired: 'https://x.test/admin/listings/v1' } as const;
    for (const [template, link] of Object.entries(links) as [EmailTemplate, string][]) {
      expect(BOOKINGLESS_TEMPLATES.has(template), template).toBe(true);
      const email = renderEmail(template, args);
      expect(email.html, template).toContain(link);
      expect(email.html + email.text, template).toContain('WXY 1234');
      expect(email.html + email.text, template).not.toMatch(/\{\w+\}|undefined|BCR-/);
    }
    // The business's reminder goes to the admin, so it links to the admin's page for the car.
    const business = renderEmail('host_document_expiring', { ...args, data: { ...data, admin: true } });
    expect(business.html).toContain('https://x.test/admin/listings/v1');
    expect(business.html).not.toContain('/host/cars/');
    const host = renderEmail('host_document_expiring', args);
    expect(host.subject).toContain('WXY 1234');
    expect(host.text).toContain(locale === 'en' ? 'Insurance' : 'Insurans');
    expect(host.text).toMatch(/2027/);
  });
});

describe('request-first emails', () => {
  const REQUEST_TEMPLATES = ['host_request_received', 'request_accepted', 'request_declined', 'request_lapsed', 'host_request_lapsed'] as const;
  // Asia/Kuala_Lumpur is UTC+8: 2031-01-02 06:30 UTC is 2:30 pm there.
  const request = booking({
    status: 'pending_payment',
    payment_status: 'unpaid',
    approval_status: 'accepted',
    host_respond_by: '2031-01-01T22:00:00Z',
    pay_by: '2031-01-02T06:30:00Z',
    paid_at: null,
    customer_phone: '0123456789',
  });
  const render = (template: EmailTemplate, locale: 'ms' | 'en', b = request) =>
    renderEmail(template, { booking: b, modelName: 'Nissan Serena', settings, locale, data: {}, appUrl: 'https://x.test' });

  it.each(['ms', 'en'] as const)('renders all five in %s with the reference and nothing left unfilled', (locale) => {
    for (const template of REQUEST_TEMPLATES) {
      const email = render(template, locale);
      expect(email.subject, template).toContain('BCR-TEST22');
      expect(email.html + email.text, template).not.toMatch(/\{\w+\}|undefined/);
    }
  });

  it('tells the renter what to pay and by when, in Kuala Lumpur time, with a link to pay', () => {
    const en = render('request_accepted', 'en');
    expect(en.text).toContain('RM1,235');
    expect(en.text).toContain(formatDateTime('2031-01-02T06:30:00Z', 'en'));
    expect(formatDateTime('2031-01-02T06:30:00Z', 'en')).toMatch(/2:30/);
    expect(en.text).toContain('Pay now: https://x.test/bookings/b1');
    expect(en.text).toContain('Total to pay: RM1,235');
    expect(en.text).not.toContain('Total paid');
    const ms = render('request_accepted', 'ms');
    expect(ms.subject).toBe('Permintaan anda diterima · BCR-TEST22');
    expect(ms.text).toContain(formatDateTime('2031-01-02T06:30:00Z', 'ms'));
  });

  it('tells the host when to answer by and sends them to their booking page, with nothing about the renter', () => {
    for (const template of ['host_request_received', 'host_request_lapsed'] as const) {
      const email = render(template, 'en');
      expect(email.html, template).toContain('https://x.test/host/bookings/b1');
      expect(email.text, template).toContain(formatDateTime('2031-01-01T22:00:00Z', 'en'));
      expect(email.html + email.text, template).not.toMatch(/Aina|aina@example|0123456789/);
    }
    expect(render('host_request_received', 'en').text).toContain('Your earnings once accepted and paid: RM700');
  });

  it("never gives the renter the host's or the car's private details, nor any bank or identity number", () => {
    for (const template of ['request_accepted', 'request_declined', 'request_lapsed'] as const) {
      for (const locale of ['ms', 'en'] as const) {
        const email = render(template, locale);
        expect(email.html + email.text, `${template} ${locale}`).not.toMatch(/host\/bookings|registration|pendaftaran|pickup address|alamat ambil|account number|nombor akaun|MyKad|\bIC\b|phone|telefon/i);
      }
    }
  });

  it('says a declined or lapsed request charged nothing, and offers other cars', () => {
    for (const template of ['request_declined', 'request_lapsed'] as const) {
      const email = render(template, 'en', { ...request, approval_status: template === 'request_declined' ? 'declined' : 'lapsed', status: 'expired' });
      expect(email.text, template).toContain('Nothing was charged.');
      expect(email.text, template).toContain('Find another car: https://x.test/#fleet');
      expect(email.text, template).not.toMatch(/payment (failed|expired)/i);
    }
  });

  it('tells a renter who paid for a request nobody accepted that a refund follows, not that a hold expired', () => {
    const flagged = render('payment_attention', 'en', { ...request, approval_status: 'lapsed', status: 'expired', payment_status: 'needs_attention', attention_reason: 'request_not_accepted' });
    expect(flagged.text).toContain('the owner had not accepted your request');
    expect(flagged.text).not.toContain('hold had expired');
    expect(render('payment_attention', 'en', { ...request, attention_reason: 'late_payment_unit_taken' }).text).toContain('hold had expired');
  });
});

describe('where a request stands', () => {
  const now = new Date('2031-01-01T00:00:00Z');
  const later = '2031-01-01T05:00:00Z';
  const earlier = '2030-12-31T23:00:00Z';
  const req = (over: Partial<Booking>) =>
    booking({ status: 'pending_payment', payment_status: 'unpaid', approval_status: 'pending', host_respond_by: later, pay_by: null, ...over });

  it('reads each request state, and an answer or payment time that has passed as ended before the scheduled task marks it', () => {
    expect(requestState(req({}), now)).toBe('waiting');
    expect(requestState(req({ host_respond_by: earlier }), now)).toBe('lapsed');
    expect(requestState(req({ status: 'expired' }), now)).toBe('lapsed');
    expect(requestState(req({ approval_status: 'lapsed', status: 'expired' }), now)).toBe('lapsed');
    expect(requestState(req({ approval_status: 'accepted', pay_by: later }), now)).toBe('accepted');
    expect(requestState(req({ approval_status: 'accepted', pay_by: earlier }), now)).toBe('unpaid');
    expect(requestState(req({ approval_status: 'accepted', pay_by: later, status: 'expired' }), now)).toBe('unpaid');
    expect(requestState(req({ approval_status: 'declined', status: 'expired' }), now)).toBe('declined');
    // A delayed payment waiting for the bank: neither a payment to make nor one not made in time, whatever the clock says.
    expect(requestState(req({ approval_status: 'accepted', pay_by: later, payment_status: 'processing' }), now)).toBe('processing');
    expect(requestState(req({ approval_status: 'accepted', pay_by: earlier, payment_status: 'processing' }), now)).toBe('processing');
    // Once confirmed or cancelled, or for an instant booking, it is a booking like any other.
    expect(requestState(req({ approval_status: 'accepted', status: 'confirmed', payment_status: 'paid' }), now)).toBeNull();
    expect(requestState(req({ approval_status: 'accepted', status: 'cancelled' }), now)).toBeNull();
    expect(requestState(booking({ status: 'pending_payment', payment_status: 'unpaid' }), now)).toBeNull();
  });

  it('labels a request by its state and any other booking by its status', () => {
    expect(bookingStatusKey(req({}), now)).toBe('request_waiting');
    expect(bookingStatusKey(req({ approval_status: 'declined', status: 'expired' }), now)).toBe('request_declined');
    expect(bookingStatusKey(booking({ status: 'expired' }), now)).toBe('expired');
  });

  it('makes the request the next step until it is confirmed, never a payment to make or one that expired', () => {
    const next = (over: Partial<Booking>) => computeBookingState({ booking: req(over), drivers: [], documents: [], agreement: null, now }).next;
    expect(next({})).toBe('request_waiting');
    expect(next({ approval_status: 'accepted', pay_by: later })).toBe('request_accepted');
    expect(next({ approval_status: 'accepted', pay_by: later, payment_status: 'processing' })).toBe('request_processing');
    expect(next({ approval_status: 'declined', status: 'expired' })).toBe('request_declined');
    expect(next({ approval_status: 'lapsed', status: 'expired' })).toBe('request_lapsed');
    expect(next({ approval_status: 'accepted', pay_by: earlier, status: 'expired' })).toBe('request_unpaid');
    // A payment that arrived for a request nobody accepted is the admin's to sort out.
    expect(next({ approval_status: 'lapsed', status: 'expired', payment_status: 'needs_attention' })).toBe('payment_attention');
  });

  it('counts the time left in hours and minutes, and nothing once it has passed', () => {
    expect(timeLeft('2031-01-01T03:25:30Z', now)).toEqual({ hours: 3, minutes: 25 });
    expect(timeLeft(earlier, now)).toEqual({ hours: 0, minutes: 0 });
  });
});

describe("the renter's list of bookings", () => {
  it('lists a request that ended unbooked with the past ones, and keeps a waiting request and a payment needing attention upcoming', async () => {
    const { splitBookings } = await import('@/lib/renter/data');
    const ahead = { starts_at: '2099-01-03T02:00:00Z', ends_at: '2099-01-05T02:00:00Z' };
    const waiting = booking({ ...ahead, id: 'w', status: 'pending_payment', payment_status: 'unpaid', approval_status: 'pending' });
    const declined = booking({ ...ahead, id: 'd', status: 'expired', payment_status: 'unpaid', approval_status: 'declined' });
    const flagged = booking({ ...ahead, id: 'f', status: 'expired', payment_status: 'needs_attention', approval_status: 'lapsed' });
    const { upcoming, past } = splitBookings([waiting, declined, flagged]);
    expect(upcoming.map((b) => b.id)).toEqual(['w', 'f']);
    expect(past.map((b) => b.id)).toEqual(['d']);
  });
});

describe('date changes of the same length', () => {
  const at = (local: string) => parseKlLocal(local)!;
  const now = at('2031-01-01T09:00');
  const confirmed = { status: 'confirmed', rental_status: 'not_started', approval_status: 'accepted', starts_at: '2031-01-10T02:00:00Z', ends_at: '2031-01-12T02:00:00Z' } as const;
  const papers = { road_tax_expiry: '2031-12-31', insurance_expiry: '2031-12-31' };
  const check = (over: Partial<Parameters<typeof dateChangeRefusal>[0]>) =>
    dateChangeRefusal({ booking: confirmed, vehicle: papers, start: at('2031-01-20T10:00'), end: at('2031-01-22T10:00'), now, leadTimeHours: 2, ...over });

  it('counts the days of the old and the new period with the same function the quote uses', () => {
    expect(sameRentalDays(at('2031-01-10T10:00'), at('2031-01-12T10:00'), at('2031-01-20T08:00'), at('2031-01-22T08:00'))).toBe(true);
    // A partial day rounds up: 2 days and 1 hour is 3 days.
    expect(sameRentalDays(at('2031-01-10T10:00'), at('2031-01-12T10:00'), at('2031-01-20T10:00'), at('2031-01-22T11:00'))).toBe(false);
    expect(sameRentalDays(at('2031-01-10T10:00'), at('2031-01-12T10:00'), at('2031-01-20T10:00'), at('2031-01-21T10:00'))).toBe(false);
    expect(sameRentalDays(at('2031-01-10T10:00'), at('2031-01-11T10:00'), at('2031-01-20T10:00'), at('2031-01-20T12:00'))).toBe(true);
  });

  it('allows a later period of the same length', () => {
    expect(check({})).toBeNull();
  });

  it('refuses a period of another length, in the order the renter would fix them', () => {
    expect(check({ end: at('2031-01-23T10:00') })).toBe('length');
    expect(check({ end: at('2031-01-21T10:00') })).toBe('length');
  });

  it('refuses a booking that is cancelled, picked up or still a request', () => {
    expect(check({ booking: { ...confirmed, status: 'cancelled' } })).toBe('not_open');
    expect(check({ booking: { ...confirmed, rental_status: 'picked_up' } })).toBe('not_open');
    expect(check({ booking: { ...confirmed, status: 'pending_payment', approval_status: 'pending' } })).toBe('not_open');
  });

  it('refuses dates that have passed, and a pickup inside the lead time', () => {
    expect(check({ start: at('2030-12-31T10:00'), end: at('2031-01-02T10:00') })).toBe('passed');
    expect(check({ start: at('2031-01-01T10:30'), end: at('2031-01-03T10:30') })).toBe('lead_time');
    expect(check({ start: at('2031-01-01T11:00'), end: at('2031-01-03T11:00') })).toBeNull();
  });

  it('refuses a return after the road tax or the insurance runs out, by the Kuala Lumpur date', () => {
    expect(check({ vehicle: { ...papers, road_tax_expiry: '2031-01-21' } })).toBe('docs_expire');
    expect(check({ vehicle: { ...papers, insurance_expiry: '2031-01-21' } })).toBe('docs_expire');
    expect(check({ vehicle: { ...papers, road_tax_expiry: '2031-01-22' } })).toBeNull();
    // A paper with no date recorded (the business's own cars) is not a reason to refuse.
    expect(check({ vehicle: { road_tax_expiry: null, insurance_expiry: null } })).toBeNull();
  });

  it('asks for a reason of 10 to 500 characters when declining', () => {
    expect(DATE_CHANGE_REASON_MIN).toBe(10);
    expect(DATE_CHANGE_REASON_MAX).toBe(500);
  });

  it.each(['ms', 'en'] as const)('tells the host the old and the new dates in Kuala Lumpur time, with a link and nothing about the renter (%s)', (locale) => {
    const data = { old_starts_at: '2031-01-03T02:00:00Z', old_ends_at: '2031-01-05T02:00:00Z', new_starts_at: '2031-01-10T08:30:00Z', new_ends_at: '2031-01-12T08:30:00Z' };
    const email = renderEmail('host_date_change_requested', { booking: booking(), modelName: 'Nissan Serena', settings, locale, data, appUrl: 'https://x.test' });
    expect(email.subject).toContain('BCR-TEST22');
    expect(email.text).toContain(`${formatDateTime(data.old_starts_at, locale)} – ${formatDateTime(data.old_ends_at, locale)}`);
    expect(email.text).toContain(`${formatDateTime(data.new_starts_at, locale)} – ${formatDateTime(data.new_ends_at, locale)}`);
    // 08:30 UTC is 4:30 pm in Kuala Lumpur.
    expect(formatDateTime(data.new_starts_at, locale)).toMatch(/4:30/);
    expect(email.html).toContain('https://x.test/host/bookings/b1');
    expect(email.html + email.text).not.toMatch(/\{\w+\}|undefined|Aina|aina@example|0123456789/);
  });

  it('words every refusal in both languages, the length one as the brief says', () => {
    for (const code of ['length', 'not_open', 'passed', 'lead_time', 'docs_expire', 'conflict'] as const) {
      expect(DATE_CHANGE_MESSAGE[code][0].length, code).toBeGreaterThan(10);
      expect(DATE_CHANGE_MESSAGE[code][1].length, code).toBeGreaterThan(10);
    }
    expect(DATE_CHANGE_MESSAGE.length).toEqual([
      'Tukar tarikh hanya untuk bilangan hari yang sama. Untuk tempoh lain, batalkan dan tempah semula.',
      'Dates can only be changed to the same number of days. For a different length, cancel and book again.',
    ]);
  });
});
