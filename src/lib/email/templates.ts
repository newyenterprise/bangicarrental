import { verificationDeadline } from '../deadline-rules';
import { fmt, type Locale } from '../i18n/config';
import { ms } from '../i18n/ms';
import { en } from '../i18n/en';
import { formatRM } from '../money';
import { formatDate, formatDateTime, klDayStart } from '../time';
import { placeLabel, type PlaceKind } from '../trip-rules';
import type { Booking, Settings } from '../types';

export type EmailTemplate =
  | 'payment_confirmed'
  | 'payment_attention'
  | 'correction_requested'
  | 'driver_approved'
  | 'agreement_ready'
  | 'ready_for_pickup'
  | 'request_outcome'
  | 'booking_cancelled'
  | 'verification_reminder'
  | 'refund_issued'
  | 'refund_bank_details_needed'
  | 'admin_booking_paid'
  | 'admin_documents_review'
  | 'admin_payment_attention'
  | 'admin_refund_pending'
  | 'admin_deposit_release_failed'
  | 'admin_cancellation_unsettled'
  | 'admin_verification_overdue'
  | 'admin_request_received'
  | 'admin_agreement_signed'
  | 'host_booking_paid'
  | 'host_booking_cancelled'
  | 'admin_booking_on_unlisted_car'
  | 'admin_return_problem'
  | 'admin_handover_refused'
  | 'admin_host_applied'
  | 'host_approved'
  | 'host_rejected'
  | 'host_suspended'
  | 'admin_listing_submitted'
  | 'admin_listing_changed'
  | 'listing_approved'
  | 'listing_rejected'
  | 'listing_suspended'
  | 'host_document_expiring'
  | 'admin_listing_expired'
  | 'admin_host_cancellations'
  | 'host_payout_sent'
  | 'host_request_received'
  | 'request_accepted'
  | 'request_declined'
  | 'request_lapsed'
  | 'host_request_lapsed'
  | 'host_date_change_requested'
  | 'host_flight_changed';

/**
 * Emails that are not about one booking: about a driver on the renter's account, about a host
 * application, about a car's papers, or about a payout to a host. They are queued without a booking and
 * link to the account's driver pages or the host, listing and earnings pages.
 */
export const BOOKINGLESS_TEMPLATES: ReadonlySet<EmailTemplate> = new Set([
  'correction_requested',
  'driver_approved',
  'admin_documents_review',
  'admin_host_applied',
  'host_approved',
  'host_rejected',
  'host_suspended',
  'admin_listing_submitted',
  'admin_listing_changed',
  'listing_approved',
  'listing_rejected',
  'listing_suspended',
  'host_document_expiring',
  'admin_listing_expired',
  'admin_host_cancellations',
  'host_payout_sent',
]);

/**
 * The emails to the host of a booking. They name the specific car (its type and registration number), since a host
 * may have more than one car of a type; the renter's emails name the car type only.
 */
export const HOST_BOOKING_TEMPLATES: ReadonlySet<EmailTemplate> = new Set([
  'host_booking_paid',
  'host_booking_cancelled',
  'host_request_received',
  'host_request_lapsed',
  'host_date_change_requested',
  'host_flight_changed',
]);

type Context = {
  /** Null for a driver or host email (see BOOKINGLESS_TEMPLATES), which is not about one booking. */
  booking: Booking | null;
  modelName: string;
  /** The booked car's registration number, read for the host's emails (HOST_BOOKING_TEMPLATES) only. */
  registrationNo?: string;
  settings: Settings;
  locale: Locale;
  data: Record<string, unknown>;
  appUrl: string;
};

export type RenderedEmail = { subject: string; html: string; text: string };

const DICT = { ms, en };

const esc = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

type Block = { p: string } | { quote: string } | { rows: [string, string][] } | { button: [string, string] };

function layout(company: string, blocks: Block[], footer: string): { html: string; text: string } {
  const html: string[] = [];
  const text: string[] = [];
  for (const block of blocks) {
    if ('p' in block) {
      html.push(`<p style="margin:0 0 16px;line-height:1.55">${esc(block.p)}</p>`);
      text.push(block.p);
    } else if ('quote' in block) {
      html.push(
        `<p style="margin:0 0 16px;padding:12px 14px;background:#f3f1e7;border-left:4px solid #f3c566;border-radius:6px;line-height:1.55;white-space:pre-line">${esc(block.quote)}</p>`,
      );
      text.push(`> ${block.quote}`);
    } else if ('rows' in block) {
      html.push(
        `<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 16px">${block.rows
          .map(
            ([k, v]) =>
              `<tr><td style="padding:8px 0;border-bottom:1px solid #dde3da;color:#58685e">${esc(k)}</td><td style="padding:8px 0;border-bottom:1px solid #dde3da;text-align:right;font-weight:700">${esc(v)}</td></tr>`,
          )
          .join('')}</table>`,
      );
      text.push(block.rows.map(([k, v]) => `${k}: ${v}`).join('\n'));
    } else {
      const [label, url] = block.button;
      html.push(
        `<p style="margin:8px 0 20px"><a href="${esc(url)}" style="display:inline-block;background:#195642;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 20px;border-radius:12px">${esc(label)}</a></p>`,
      );
      text.push(`${label}: ${url}`);
    }
  }
  return {
    html: `<!doctype html><html><body style="margin:0;background:#faf9f4;font-family:Arial,Helvetica,sans-serif;color:#163c33;font-size:16px"><div style="max-width:560px;margin:0 auto;padding:28px 20px"><p style="margin:0 0 22px;font-weight:900;font-size:20px;letter-spacing:-0.5px">${esc(company)}</p>${html.join('')}<p style="margin:28px 0 0;font-size:13px;color:#617066;line-height:1.5">${esc(footer)}</p></div></body></html>`,
    text: `${text.join('\n\n')}\n\n${footer}`,
  };
}

/** Both directions' delivery fees, in sen: nothing on a booking made before places existed. */
const deliverySen = (booking: Booking) => (booking.pickup_fee_sen ?? 0) + (booking.return_fee_sen ?? 0);

/**
 * The lines of what was paid: the rental, the service fee, the delivery fees and the deposit when each applies, then
 * the total. A booking made before fees has none of them, so it shows its rental and total only.
 */
function priceRows(booking: Booking, [rental, serviceFee, deposit, total, delivery]: [string, string, string, string, string]): [string, string][] {
  const rows: [string, string][] = [[rental, formatRM(booking.rental_total_sen)]];
  if (booking.service_fee_sen > 0) rows.push([serviceFee, formatRM(booking.service_fee_sen)]);
  if (deliverySen(booking) > 0) rows.push([delivery, formatRM(deliverySen(booking))]);
  if (booking.deposit_online && booking.deposit_sen > 0) rows.push([deposit, formatRM(booking.deposit_sen)]);
  rows.push([total, formatRM(booking.total_sen)]);
  return rows;
}

type PlaceWords = { pickupPlace: string; returnPlace: string; arrivingFlight: string; departingFlight: string; renterAddressAway: string; host?: string };

const isKlia = (place: PlaceKind) => place === 'klia_t1' || place === 'klia_t2';

/**
 * Where the car is handed over each way, and the flights of a KLIA leg. A booking made before places existed reads
 * as the host's location both ways. The renter's address is written only when withAddress is set (an email to the
 * renter, or to the host of a confirmed booking); otherwise an address leg is named by its kind and road distance.
 */
function placeRows(booking: Booking, w: PlaceWords, locale: Locale, withAddress: boolean): [string, string][] {
  const leg = (place: PlaceKind, address: string | null, distanceM: number | null) => {
    if (place === 'host' && w.host) return w.host;
    if (place !== 'address') return placeLabel({ place }, locale);
    if (withAddress && address) return address;
    return fmt(w.renterAddressAway, { km: typeof distanceM === 'number' ? Math.ceil(distanceM / 1000) : '-' });
  };
  const pickup = booking.pickup_place ?? 'host';
  const back = booking.return_place ?? 'host';
  const rows: [string, string][] = [[w.pickupPlace, leg(pickup, booking.pickup_address, booking.pickup_distance_m)]];
  if (isKlia(pickup) && booking.flight_number) {
    rows.push([w.arrivingFlight, booking.flight_arrives_at ? `${booking.flight_number} · ${formatDateTime(booking.flight_arrives_at, locale)}` : booking.flight_number]);
  }
  rows.push([w.returnPlace, leg(back, booking.return_address, booking.return_distance_m)]);
  if (isKlia(back) && booking.return_flight_number) rows.push([w.departingFlight, booking.return_flight_number]);
  return rows;
}

/** The operator's words for the places, bilingual in one message. */
const ADMIN_PLACE_WORDS: PlaceWords = {
  pickupPlace: 'Tempat ambil / Pickup place',
  returnPlace: 'Tempat pulang / Return place',
  arrivingFlight: 'Penerbangan tiba / Arriving flight',
  departingFlight: 'Penerbangan berlepas / Departing flight',
  renterAddressAway: 'Alamat penyewa / Renter’s address, {km} km',
  host: "Lokasi tuan rumah / Host's location",
};

/** The settlement steps of a cancellation, as the admin's alert names them. */
const SETTLEMENT_STEP: Record<string, string> = {
  rental: 'Bayaran balik sewa / Rental refund',
  service_fee: 'Bayaran balik caj perkhidmatan / Service fee refund',
  deposit: 'Pemulangan deposit / Deposit return',
  earning: 'Pendapatan hos / Host earning',
  penalty: 'Penalti hos / Host penalty',
};

/** What a refund returns, for the operator's bilingual alerts. */
const ADMIN_REFUND_PURPOSE: Record<string, string> = {
  rental: 'Sewa / Rental',
  rental_delivery: 'Sewa dan penghantaran / Rental and delivery',
  service_fee: 'Caj perkhidmatan / Service fee',
  deposit: 'Deposit / Deposit',
};

/**
 * The key of a refund's purpose for its wording: a rental refund of a booking with delivery fees is named the rental
 * and delivery, since the fees are refunded under the rental purpose. An old email with no purpose is a rental refund.
 */
function refundPurposeKey(purpose: string, booking: Pick<Booking, 'pickup_fee_sen' | 'return_fee_sen'>): string {
  const key = purpose === 'service_fee' || purpose === 'deposit' ? purpose : 'rental';
  return key === 'rental' && (booking.pickup_fee_sen ?? 0) + (booking.return_fee_sen ?? 0) > 0 ? 'rental_delivery' : key;
}

export function renderEmail(template: EmailTemplate, ctx: Context): RenderedEmail {
  const { booking } = ctx;
  if (!booking) return renderBookinglessEmail(template, ctx);
  const { settings, locale, data, appUrl, modelName } = ctx;
  const e = DICT[locale].email;
  const company = settings.display_name || 'Bangi Car Rental';
  const reference = booking.reference;
  const bookingUrl = `${appUrl}/bookings/${booking.id}`;
  const adminUrl = `${appUrl}/admin/bookings/${booking.id}`;
  const hostUrl = `${appUrl}/host/bookings/${booking.id}`;
  const footer = fmt(e.footer, { company });
  const greeting: Block = { p: fmt(e.greeting, { name: booking.customer_name.split(' ')[0] || booking.customer_name }) };
  const summary: Block = {
    rows: [
      [e.reference, reference],
      [e.vehicle, modelName],
      [e.pickup, formatDateTime(booking.starts_at, locale)],
      [e.return, formatDateTime(booking.ends_at, locale)],
    ],
  };
  const access: Block = { p: e.accessNote };
  const str = (key: string) => (typeof data[key] === 'string' ? (data[key] as string) : '');
  const done = (subject: string, blocks: Block[]) => ({ subject, ...layout(company, blocks, footer) });
  // The renter's own emails, and the host's once the booking is paid, name the address; a request names its kind and distance.
  const places = (withAddress: boolean): Block => ({ rows: placeRows(booking, e, locale, withAddress) });
  const priceLabels = (total: string): [string, string, string, string, string] => [e.priceRental, fmt(e.priceServiceFee, { pct: booking.service_fee_pct }), e.priceDeposit, total, e.priceDelivery];
  // The host's own car: its type and registration number.
  const hostCar = ctx.registrationNo ? `${modelName} · ${ctx.registrationNo}` : modelName;
  const hostSummary: Block = {
    rows: [
      [e.reference, reference],
      [e.vehicle, hostCar],
      [e.pickup, formatDateTime(booking.starts_at, locale)],
      [e.return, formatDateTime(booking.ends_at, locale)],
    ],
  };

  switch (template) {
    case 'payment_confirmed': {
      const deadline = verificationDeadline(new Date(booking.starts_at), new Date(booking.paid_at ?? booking.created_at), settings.verification_deadline_hours);
      const blocks: Block[] = [
        greeting,
        { p: fmt(e.paymentConfirmedBody, { amount: formatRM(booking.total_sen) }) },
        summary,
        places(true),
        { rows: priceRows(booking, priceLabels(e.priceTotal)) },
        { p: fmt(e.paymentConfirmedNext, { deadline: formatDateTime(deadline, locale) }) },
      ];
      if (booking.deposit_sen > 0) {
        // A booking made before the deposit was paid online still takes it in person.
        blocks.push({ p: fmt(booking.deposit_online ? e.depositHeldNote : e.depositReminder, { amount: formatRM(booking.deposit_sen) }) });
      }
      blocks.push({ button: [e.openDashboard, bookingUrl] }, access);
      return done(fmt(e.paymentConfirmedSubject, { reference }), blocks);
    }
    case 'payment_attention':
      // A payment for a request the host never accepted is not about an expired hold: say what it is.
      return done(fmt(e.paymentAttentionSubject, { reference }), [
        greeting,
        { p: booking.attention_reason === 'request_not_accepted' ? e.paymentAttentionRequestBody : e.paymentAttentionBody },
        summary,
      ]);
    case 'correction_requested':
      return done(fmt(e.correctionSubject, { reference }), [
        greeting,
        { p: fmt(e.correctionBody, { driver: str('driver') }) },
        { quote: str('reason') },
        { button: [e.correctionCta, bookingUrl] },
        access,
      ]);
    // Always about the account's driver or the host application, even if a booking was attached.
    case 'driver_approved':
    case 'admin_host_applied':
    case 'host_approved':
    case 'host_rejected':
    case 'host_suspended':
    case 'admin_listing_submitted':
    case 'admin_listing_changed':
    case 'listing_approved':
    case 'listing_rejected':
    case 'listing_suspended':
    case 'host_document_expiring':
    case 'admin_listing_expired':
    case 'admin_host_cancellations':
    case 'host_payout_sent':
      return renderBookinglessEmail(template, ctx);
    case 'agreement_ready':
      return done(fmt(e.agreementReadySubject, { reference }), [
        greeting,
        { p: e.agreementReadyBody },
        summary,
        { button: [e.agreementCta, `${bookingUrl}/agreement`] },
        access,
      ]);
    // A KLIA pickup says where to meet at the terminal, in the renter's language (the other one when it is empty).
    case 'ready_for_pickup': {
      const blocks: Block[] = [greeting, { p: e.readyBody }, summary, places(true)];
      const pickup = booking.pickup_place ?? 'host';
      if (isKlia(pickup)) {
        const terminal = pickup === 'klia_t1' ? 'klia_t1' : 'klia_t2';
        const other = locale === 'ms' ? 'en' : 'ms';
        const meeting = (settings[`${terminal}_instructions_${locale}`] || settings[`${terminal}_instructions_${other}`] || '').trim();
        if (meeting) blocks.push({ p: fmt(e.kliaMeeting, { terminal: placeLabel({ place: pickup }, locale) }) }, { quote: meeting });
      }
      blocks.push({ button: [e.openDashboard, bookingUrl] }, access);
      return done(fmt(e.readySubject, { reference }), blocks);
    }
    case 'request_outcome': {
      const approved = str('status') === 'approved';
      const body = !approved ? e.requestDeclined : str('kind') === 'cancellation' ? e.requestApprovedCancellation : e.requestApprovedDateChange;
      const blocks: Block[] = [greeting, { p: body }, summary];
      if (str('response')) blocks.push({ p: e.ownerNote }, { quote: str('response') });
      blocks.push({ button: [e.openDashboard, bookingUrl] });
      return done(fmt(e.requestOutcomeSubject, { reference }), blocks);
    }
    // What goes back, line by line, and how: to the card, or by a bank transfer that needs the renter's bank details.
    case 'booking_cancelled': {
      const blocks: Block[] = [greeting, { p: e.cancelledBody }, summary];
      // The renter's own reason, and the reason the system writes for a missed deadline or expired papers, are not a note from the owner.
      if (str('reason') && str('by') !== 'renter' && str('by') !== 'deadline' && str('by') !== 'expired_papers') blocks.push({ p: e.ownerNote }, { quote: str('reason') });
      // A deadline the renter missed and papers that ran out are not the renter's own cancellation: say which it was.
      if (str('by') === 'deadline') blocks.push({ p: e.cancelledByDeadline });
      if (str('by') === 'expired_papers') blocks.push({ p: e.cancelledByPapers });
      const refund = typeof data.refund === 'object' && data.refund !== null ? (data.refund as Record<string, unknown>) : null;
      if (refund) {
        const sen = (key: string) => (typeof refund[key] === 'number' ? (refund[key] as number) : 0);
        const outcome = typeof data.outcome === 'object' && data.outcome !== null ? (data.outcome as Record<string, unknown>) : null;
        // The delivery fees go back in the rental refund; shown on their own line, as on the page the renter confirmed.
        const deliverySen = Math.min(sen('rental_sen'), typeof outcome?.deliveryRefundSen === 'number' ? outcome.deliveryRefundSen : 0);
        const rentalSen = sen('rental_sen') - deliverySen;
        const rows: [string, string][] = [];
        if (rentalSen > 0) rows.push([e.cancelledRefundRental, formatRM(rentalSen)]);
        if (deliverySen > 0) rows.push([e.cancelledRefundDelivery, formatRM(deliverySen)]);
        if (sen('service_fee_sen') > 0) rows.push([e.cancelledRefundServiceFee, formatRM(sen('service_fee_sen'))]);
        if (sen('deposit_sen') > 0) rows.push([e.cancelledRefundDeposit, formatRM(sen('deposit_sen'))]);
        if (rows.length > 0) {
          rows.push([e.cancelledRefundTotal, formatRM(sen('total_sen'))]);
          blocks.push({ p: e.cancelledRefundIntro }, { rows });
        } else {
          blocks.push({ p: e.cancelledRefundNone });
        }
        if (outcome && typeof outcome.refundPct === 'number' && outcome.refundPct < 100 && rentalSen > 0 && (str('by') === 'renter' || str('by') === 'admin_policy' || str('by') === 'deadline' || str('by') === 'no_show')) {
          blocks.push({ p: fmt(e.cancelledPartial, { pct: outcome.refundPct }) });
        }
        if (rows.length > 0) {
          const transfer = data.method === 'transfer';
          blocks.push({ p: transfer ? e.cancelledByTransfer : e.cancelledByCard });
          if (transfer) blocks.push({ button: [e.refundBankCta, `${appUrl}/account/bank`] });
        }
      }
      blocks.push({ button: [e.openDashboard, bookingUrl] });
      return done(fmt(e.cancelledSubject, { reference }), blocks);
    }
    // Sent once, within a day of the verification deadline, to a renter who still owes driver details or a signature.
    case 'verification_reminder': {
      const given = new Date(str('deadline'));
      const deadline = formatDateTime(Number.isNaN(given.getTime()) ? verificationDeadline(new Date(booking.starts_at), new Date(booking.paid_at ?? booking.created_at), settings.verification_deadline_hours) : given, locale);
      return done(fmt(e.verificationReminderSubject, { reference, deadline }), [
        greeting,
        { p: fmt(e.verificationReminderBody, { reference, deadline }) },
        summary,
        { button: [e.openDashboard, bookingUrl] },
        access,
      ]);
    }
    // A refund the admin paid by bank transfer names the transfer's reference; a card refund went back to the original payment method.
    case 'refund_issued': {
      const amount = typeof data.amount_sen === 'number' ? formatRM(data.amount_sen) : '';
      const purpose = e.refundPurpose[refundPurposeKey(str('purpose'), booking) as keyof typeof e.refundPurpose];
      const transfer = str('transfer_reference');
      const blocks: Block[] = [greeting, { p: fmt(transfer ? e.refundTransferBody : e.refundBody, { amount, purpose }) }];
      if (str('reason')) blocks.push({ p: e.refundReason }, { quote: str('reason') });
      const rows: [string, string][] = [[e.reference, reference]];
      if (transfer) rows.push([e.refundTransferRef, transfer]);
      blocks.push({ rows }, { button: [e.openDashboard, bookingUrl] });
      return done(fmt(e.refundSubject, { reference }), blocks);
    }
    // Never the account number: the renter enters it on the site, and only the admin refund queue shows it.
    case 'refund_bank_details_needed': {
      const amount = typeof data.amount_sen === 'number' ? formatRM(data.amount_sen) : '';
      const purpose = e.refundPurpose[refundPurposeKey(str('purpose'), booking) as keyof typeof e.refundPurpose];
      return done(fmt(e.refundBankSubject, { reference }), [
        greeting,
        { p: fmt(e.refundBankBody, { amount, purpose }) },
        { rows: [[e.reference, reference]] },
        { button: [e.refundBankCta, `${appUrl}/account/bank`] },
      ]);
    }
    // Operator alerts: short, bilingual in one message, link to the admin booking page.
    case 'admin_booking_paid':
      return done(`Tempahan baharu dibayar / New paid booking · ${reference}`, [
        { p: `${booking.customer_name} telah membayar ${formatRM(booking.total_sen)}. / ${booking.customer_name} paid ${formatRM(booking.total_sen)}.` },
        summary,
        // The operator's alert names an address leg by its distance: the address itself is on the booking page.
        { rows: placeRows(booking, ADMIN_PLACE_WORDS, 'en', false) },
        {
          rows: priceRows(booking, [
            'Sewa / Rental',
            `Caj perkhidmatan / Service fee (${booking.service_fee_pct}%)`,
            'Deposit / Deposit',
            'Jumlah dibayar / Total paid',
            'Penghantaran dan pengambilan / Delivery and collection',
          ]),
        },
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    case 'admin_documents_review':
      return done(`Dokumen untuk disemak / Documents to review · ${reference}`, [
        { p: `Pemandu ${str('driver')} menunggu semakan. / Driver ${str('driver')} is awaiting review.` },
        summary,
        { button: ['Semak sekarang / Review now', adminUrl] },
      ]);
    case 'admin_payment_attention':
      return done(`PERHATIAN bayaran / Payment needs ATTENTION · ${reference}`, [
        {
          p: 'Bayaran diterima tetapi tempahan tidak dapat disahkan. Semak dan buat bayaran balik jika perlu. / A payment was received but the booking could not be confirmed. Review it and refund if needed.',
        },
        { rows: [['Sebab / Reason', str('reason')]] },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    case 'admin_refund_pending': {
      const amount = typeof data.amount_sen === 'number' ? formatRM(data.amount_sen) : '-';
      return done(`Bayaran balik menunggu pindahan bank / Refund waiting for a bank transfer · ${reference}`, [
        {
          p: 'Bayaran ini tidak boleh dipulangkan secara automatik. Buat pindahan bank kepada penyewa, kemudian rekodkan rujukannya. / This payment cannot be refunded automatically. Make a bank transfer to the renter, then record its reference.',
        },
        { rows: [['Jumlah / Amount', amount], ['Untuk / For', ADMIN_REFUND_PURPOSE[refundPurposeKey(str('purpose'), booking)]], ['Sebab / Reason', str('reason') || '-']] },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    }
    // The scheduled task held a deposit whose automatic refund cannot succeed by retrying. No bank details here.
    case 'admin_deposit_release_failed':
      return done(`Deposit tidak dapat dipulangkan / Deposit could not be returned · ${reference}`, [
        {
          p: 'Pemulangan automatik deposit dalam talian gagal dan deposit kini ditahan. Buka tempahan untuk memulangkannya sekarang atau melalui borang Bayaran balik. / The automatic return of the online deposit failed and the deposit is now held. Open the booking to return it now or with the Refund form.',
        },
        { rows: [['Kod ralat / Error code', str('code') || '-']] },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    // A cancelled booking whose settlement stopped at a step the scheduled task may not get past by itself.
    case 'admin_cancellation_unsettled': {
      const raw = Array.isArray(data.steps) ? (data.steps as unknown[]).map(String) : [];
      const steps = raw.map((step) => SETTLEMENT_STEP[step] ?? step);
      // A refund the payment provider refused is never tried again (its key returns the same failed refund).
      const refused = Array.isArray(data.refunds_failed) ? (data.refunds_failed as unknown[]).map(String) : [];
      const retried = raw.filter((step) => !refused.includes(step));
      const paragraphs = refused.length
        ? [
            {
              p: `Tempahan ini telah dibatalkan, tetapi bayaran balik gagal di pihak penyedia pembayaran (${refused.map((step) => SETTLEMENT_STEP[step] ?? step).join(', ')}). Bayaran balik yang gagal tidak dicuba semula: ia mesti dibayar secara manual dengan borang Bayaran balik di halaman tempahan ini. Penyelesaian selesai dengan sendirinya selepas itu. / This booking was cancelled, but the refund failed at the payment provider. A failed refund is not tried again: it must be paid by hand with the Refund form on this booking's page. The settlement then finishes on its own.`,
            },
            ...(retried.length ? [{ p: 'Langkah lain yang gagal dicuba semula setiap minit. / The other failed steps are tried again every minute.' }] : []),
          ]
        : [
            {
              p: 'Tempahan ini telah dibatalkan, tetapi satu langkah penyelesaian wangnya gagal. Ia dicuba semula setiap minit. Jika bayaran balik gagal, ia mungkin perlu dibuat secara manual melalui borang Bayaran balik. / This booking was cancelled, but a step settling its money failed. It is tried again every minute. If a refund failed, it may need to be made by hand with the Refund form.',
            },
          ];
      return done(`Pembatalan belum selesai / Cancellation not settled · ${reference}`, [
        ...paragraphs,
        { rows: [['Langkah gagal / Failed step', steps.join(', ') || '-']] },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    }
    case 'admin_request_received':
      return done(`Permintaan pelanggan / Customer request · ${reference}`, [
        { p: `Permintaan baharu: ${str('kind')}. / New request: ${str('kind')}.` },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    case 'admin_agreement_signed':
      return done(`Perjanjian ditandatangani / Agreement signed · ${reference}`, [
        { p: 'Tempahan ini sedia untuk diambil. / This booking is ready for pickup.' },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    // To the host of the car: no renter details, those are shown in the host's own booking page.
    case 'host_booking_paid':
      return done(fmt(e.hostBookingPaidSubject, { reference }), [{ p: e.hostBookingPaidBody }, hostSummary, places(true), { button: [e.hostBookingPaidCta, hostUrl] }]);
    // Request-first. The host is told when to answer by, and nothing about the renter: the host's booking page shows
    // their name, and their phone once the booking is confirmed. The renter is told the time to pay by, and nothing
    // about the host: the pickup details come once the booking is confirmed and ready, as for any booking.
    case 'host_request_received':
      return done(fmt(e.hostRequestReceivedSubject, { reference }), [
        { p: fmt(e.hostRequestReceivedBody, { time: booking.host_respond_by ? formatDateTime(booking.host_respond_by, locale) : '-' }) },
        hostSummary,
        // Not confirmed yet: the place kind and the distance, never the renter's address.
        places(false),
        { rows: [[e.hostRequestEarning, formatRM(booking.host_earnings_sen)]] },
        { button: [e.hostRequestCta, hostUrl] },
      ]);
    case 'request_accepted':
      return done(fmt(e.requestAcceptedSubject, { reference }), [
        greeting,
        { p: fmt(e.requestAcceptedBody, { amount: formatRM(booking.total_sen), time: booking.pay_by ? formatDateTime(booking.pay_by, locale) : '-' }) },
        summary,
        { rows: priceRows(booking, priceLabels(e.priceToPay)) },
        { button: [e.requestPayCta, bookingUrl] },
        access,
      ]);
    case 'request_declined':
      return done(fmt(e.requestDeclinedSubject, { reference }), [greeting, { p: e.requestDeclinedBody }, summary, { button: [e.requestFindCta, `${appUrl}/#fleet`] }]);
    case 'request_lapsed':
      return done(fmt(e.requestLapsedSubject, { reference }), [greeting, { p: e.requestLapsedBody }, summary, { button: [e.requestFindCta, `${appUrl}/#fleet`] }]);
    // The host is told of a renter's date change request: the old and the new dates in Kuala Lumpur time, nothing about the renter.
    case 'host_date_change_requested': {
      const period = (from: string, to: string) => (from && to ? `${formatDateTime(from, locale)} – ${formatDateTime(to, locale)}` : '-');
      return done(fmt(e.hostDateChangeSubject, { reference }), [
        { p: e.hostDateChangeBody },
        { rows: [[e.reference, reference], [e.vehicle, hostCar], [e.hostDateChangeCurrent, period(str('old_starts_at'), str('old_ends_at'))], [e.hostDateChangeRequested, period(str('new_starts_at'), str('new_ends_at'))]] },
        { button: [e.hostDateChangeCta, hostUrl] },
      ]);
    }
    // The renter corrected the flight of a KLIA pickup: the new flight and landing time, as the renter sent them.
    case 'host_flight_changed': {
      const lands = str('flight_arrives_at');
      const rows: [string, string][] = [
        [e.reference, reference],
        [e.vehicle, hostCar],
        [e.pickup, formatDateTime(booking.starts_at, locale)],
        [e.pickupPlace, placeLabel({ place: booking.pickup_place ?? 'host' }, locale)],
        [e.arrivingFlight, str('flight_number') || '-'],
        [e.flightLandsAt, lands ? formatDateTime(lands, locale) : '-'],
      ];
      if (str('return_flight_number')) rows.push([e.departingFlight, str('return_flight_number')]);
      return done(fmt(e.hostFlightChangedSubject, { reference }), [{ p: e.hostFlightChangedBody }, { rows }, { button: [e.hostBookingPaidCta, hostUrl] }]);
    }
    case 'host_request_lapsed':
      return done(fmt(e.hostRequestLapsedSubject, { reference }), [
        { p: fmt(e.hostRequestLapsedBody, { time: booking.host_respond_by ? formatDateTime(booking.host_respond_by, locale) : '-' }) },
        hostSummary,
        { button: [e.hostBookingPaidCta, hostUrl] },
      ]);
    // Who cancelled, and what the host earns from it (and any penalty).
    case 'host_booking_cancelled': {
      const by = str('by');
      const who = by === 'host' || by === 'expired_papers' || by === 'no_show' || by === 'deadline' ? by : by.startsWith('admin') ? 'admin' : 'renter';
      const rows: [string, string][] = [];
      // The business's own car records no earning or penalty for its host (the admin): no such lines.
      const business = data.host_is_business === true;
      if (!business && typeof data.host_earning_sen === 'number' && data.host_earning_sen > 0) rows.push([e.hostCancelledEarning, formatRM(data.host_earning_sen)]);
      if (!business && typeof data.host_penalty_sen === 'number' && data.host_penalty_sen > 0) rows.push([e.hostCancelledPenalty, formatRM(data.host_penalty_sen)]);
      return done(fmt(e.hostBookingCancelledSubject, { reference }), [
        { p: e.hostBookingCancelledBody },
        { p: e.hostCancelledBy[who] },
        hostSummary,
        ...(rows.length ? [{ rows }] : []),
        { button: [e.hostBookingPaidCta, hostUrl] },
      ]);
    }
    case 'admin_booking_on_unlisted_car': {
      const rows: [string, string][] = [];
      if (str('listing_status')) rows.push(['Status kereta / Car status', str('listing_status')]);
      if (str('host_status')) rows.push(['Status hos / Host status', str('host_status')]);
      return done(`Tempahan dibayar untuk kereta tidak disenaraikan / Paid booking on an unlisted car · ${reference}`, [
        {
          p: 'Satu tempahan telah dibayar untuk kereta yang tidak disenaraikan atau hosnya belum diluluskan. Tempahan ini disahkan; semak sama ada ia boleh diteruskan. / A booking was paid for a car that is not listed or whose host is not approved. The booking is confirmed; check whether it can go ahead.',
        },
        ...(rows.length ? [{ rows }] : []),
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    }
    // The deadline passed on a booking that is waiting for the admin (a review, an agreement, a payment): it is not cancelled.
    case 'admin_verification_overdue':
      return done(`Pengesahan tertunggak / Verification overdue · ${reference}`, [
        {
          p: 'Tarikh akhir pengesahan telah lalu dan tempahan ini belum sedia untuk diambil, tetapi langkah seterusnya di pihak admin (semakan pemandu, perjanjian atau bayaran). Tempahan tidak dibatalkan. / The verification deadline has passed and this booking is not ready for pickup, but the next step is the admin’s (a driver review, the agreement or a payment). The booking was not cancelled.',
        },
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    case 'admin_return_problem':
      return done(`Masalah semasa pemulangan / Problem at return · ${reference}`, [
        { p: 'Kereta telah dipulangkan dengan masalah. Semak dan selesaikan deposit. / The car was returned with a problem. Review it and settle the deposit.' },
        ...(str('note') ? [{ quote: str('note') }] : []),
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
    case 'admin_handover_refused':
      return done(`Kereta tidak dapat diserahkan / Car could not be handed over · ${reference}`, [
        {
          p: 'Kereta untuk tempahan ini tidak dapat diserahkan kepada penyewa. Tempahan belum dibatalkan dan tiada bayaran balik dibuat; putuskan langkah seterusnya. / The car for this booking could not be handed over to the renter. The booking is not cancelled and nothing was refunded; decide what happens next.',
        },
        ...(str('note') ? [{ quote: str('note') }] : []),
        summary,
        { button: ['Buka tempahan / Open booking', adminUrl] },
      ]);
  }
}

/** What a host changed on an approved car without a review, for the operator's bilingual alert. */
const LISTING_CHANGE: Record<string, string> = {
  photos: 'Gambar / Photos',
  description_ms: 'Penerangan (BM) / Description (Malay)',
  description_en: 'Penerangan (BI) / Description (English)',
};

/** A car paper's expiry date key (YYYY-MM-DD) as a readable date. */
const expiryDate = (key: string, locale: Locale) => (/^\d{4}-\d{2}-\d{2}$/.test(key) ? formatDate(klDayStart(key), locale) : '-');

/** An email with no booking: about the driver on the renter's account, or about a host application. */
function renderBookinglessEmail(template: EmailTemplate, ctx: Context): RenderedEmail {
  const { settings, locale, data, appUrl } = ctx;
  const e = DICT[locale].email;
  const company = settings.display_name || 'Bangi Car Rental';
  const footer = fmt(e.footer, { company });
  const str = (key: string) => (typeof data[key] === 'string' ? (data[key] as string) : '');
  const driver = str('driver');
  const driverId = str('driver_id');
  const name = str('name') || '-';
  const done = (subject: string, blocks: Block[]) => ({ subject, ...layout(company, blocks, footer) });
  const greeting: Block = { p: e.greetingPlain };
  const access: Block = { p: e.accessNote };

  switch (template) {
    case 'correction_requested':
      return done(fmt(e.driverCorrectionSubject, { driver }), [
        greeting,
        { p: fmt(e.correctionBody, { driver }) },
        { quote: str('reason') },
        { button: [e.correctionCta, `${appUrl}/account/drivers/${driverId}`] },
        access,
      ]);
    case 'driver_approved':
      return done(fmt(e.driverApprovedSubject, { driver }), [
        greeting,
        { p: fmt(e.driverApprovedBody, { driver }) },
        { button: [e.openDrivers, `${appUrl}/account/drivers`] },
        access,
      ]);
    // Operator alert: bilingual in one message, links to the driver's review page.
    case 'admin_documents_review':
      return done(`Pemandu untuk disemak / Driver to review · ${driver}`, [
        { p: `Pemandu ${driver} menunggu semakan. / Driver ${driver} is awaiting review.` },
        { button: ['Semak sekarang / Review now', `${appUrl}/admin/review/${driverId}`] },
      ]);
    // Host application emails. The host's identity and bank details are never put in an email.
    case 'admin_host_applied':
      return done(`Permohonan hos baharu / New host application · ${name}`, [
        { p: `${name} memohon menjadi hos. / ${name} applied to become a host.` },
        { button: ['Semak sekarang / Review now', `${appUrl}/admin/hosts/${str('host_id')}`] },
      ]);
    case 'host_approved':
      return done(e.hostApprovedSubject, [
        { p: fmt(e.hostApprovedBody, { name }) },
        { button: [e.hostApprovedCta, `${appUrl}/host`] },
        access,
      ]);
    case 'host_rejected':
      return done(e.hostRejectedSubject, [
        { p: fmt(e.hostRejectedBody, { name }) },
        { quote: str('note') },
        { p: e.hostRejectedNext },
        { button: [e.hostRejectedCta, `${appUrl}/host/apply`] },
      ]);
    case 'host_suspended':
      return done(e.hostSuspendedSubject, [
        { p: fmt(e.hostSuspendedBody, { name }) },
        { quote: str('note') },
        { button: [e.hostSuspendedCta, `${appUrl}/host/apply`] },
      ]);
    // Listing emails. Only the car's model, registration and the host's display name appear.
    case 'admin_listing_submitted':
      return done(`Kereta untuk disemak / Car to review · ${str('car')}`, [
        { p: `${name} menghantar ${str('car')} untuk semakan. / ${name} sent ${str('car')} for review.` },
        { button: ['Semak sekarang / Review now', `${appUrl}/admin/listings/${str('vehicle_id')}`] },
      ]);
    // A host changed what an approved car shows without a review: the car stays as it is, and the admin looks.
    case 'admin_listing_changed': {
      const changes = Array.isArray(data.changes) ? (data.changes as unknown[]).filter((c): c is string => typeof c === 'string' && c in LISTING_CHANGE) : [];
      return done(`Kereta diubah tanpa semakan / Car changed without review · ${str('car')}`, [
        {
          p: `${name} mengubah ${str('car')}. Perubahan ini dipaparkan tanpa semakan dan status kereta tidak berubah; semak sama ada ia sesuai. / ${name} changed ${str('car')}. These changes are shown without a review and the car keeps its status; check that they are suitable.`,
        },
        { rows: changes.map((c) => [LISTING_CHANGE[c], 'Diubah / Changed'] as [string, string]) },
        { p: 'Perubahan lain dalam jam yang sama tidak diemel; halaman kereta menunjukkan keadaan semasa. / Further changes within the same hour are not emailed; the car’s page shows it as it is now.' },
        { button: ['Semak sekarang / Review now', `${appUrl}/admin/listings/${str('vehicle_id')}`] },
      ]);
    }
    case 'listing_approved':
      return done(fmt(e.listingApprovedSubject, { car: str('car') }), [
        { p: fmt(e.listingApprovedBody, { name, car: str('car') }) },
        { button: [e.listingApprovedCta, `${appUrl}/host/cars/${str('vehicle_id')}`] },
        access,
      ]);
    case 'listing_rejected':
      return done(fmt(e.listingRejectedSubject, { car: str('car') }), [
        { p: fmt(e.listingRejectedBody, { name, car: str('car') }) },
        { quote: str('note') },
        { p: e.listingRejectedNext },
        { button: [e.listingRejectedCta, `${appUrl}/host/cars/${str('vehicle_id')}`] },
      ]);
    case 'listing_suspended':
      return done(fmt(e.listingSuspendedSubject, { car: str('car') }), [
        { p: fmt(e.listingSuspendedBody, { name, car: str('car') }) },
        { quote: str('note') },
        { p: e.listingSuspendedNext },
        { button: [e.listingSuspendedCta, `${appUrl}/host/cars/${str('vehicle_id')}`] },
      ]);
    // Car papers. The host is told which paper, and the admin sees the same in one bilingual message.
    case 'host_document_expiring': {
      const paper = str('paper') === 'insurance' ? e.paperInsurance : e.paperRoadTax;
      const days = typeof data.days === 'number' ? data.days : 0;
      return done(fmt(e.documentExpiringSubject, { paper, car: str('car') }), [
        { p: fmt(e.documentExpiringBody, { name, car: str('car'), paper, date: expiryDate(str('expiry'), locale), days: String(days) }) },
        { rows: [[e.registrationNo, str('registration_no') || '-'], [paper, expiryDate(str('expiry'), locale)]] },
        { p: e.documentExpiringNext },
        // The business's reminder goes to the admin, who has no host area: link to the admin's page for the car.
        { button: [e.documentExpiringCta, `${appUrl}/${data.admin === true ? 'admin/listings' : 'host/cars'}/${str('vehicle_id')}`] },
      ]);
    }
    case 'admin_listing_expired': {
      const kind = str('paper') === 'insurance' ? ['Insurans', 'Insurance'] : ['Cukai jalan', 'Road tax'];
      return done(`Dokumen kereta tamat / Car papers expired · ${str('car')}`, [
        {
          p: `${kind[0]} untuk ${str('car')} (hos: ${name}) telah tamat pada ${expiryDate(str('expiry'), 'ms')}. Kereta masih disenaraikan, tetapi tempahan baharu dan penyerahan kunci ditolak sehingga tarikh dikemas kini. / The ${kind[1].toLowerCase()} for ${str('car')} (host: ${name}) expired on ${expiryDate(str('expiry'), 'en')}. The car is still listed, but new bookings and handovers are refused until the date is updated.`,
        },
        { rows: [['No. pendaftaran / Registration', str('registration_no') || '-'], [`${kind[0]} / ${kind[1]}`, expiryDate(str('expiry'), 'en')]] },
        { button: ['Buka kereta / Open the car', `${appUrl}/admin/listings/${str('vehicle_id')}`] },
      ]);
    }
    // A host who has cancelled confirmed bookings as often as the settings say within their window: the admin looks at them.
    case 'admin_host_cancellations': {
      const count = typeof data.count === 'number' ? data.count : 0;
      const days = typeof data.days === 'number' ? data.days : 0;
      return done(`Hos kerap membatalkan / Host cancelling often · ${name}`, [
        {
          p: `${name} telah membatalkan ${count} tempahan yang disahkan dalam ${days} hari. Semak sebab pembatalan dan putuskan sama ada perlu bertindak. / ${name} has cancelled ${count} confirmed bookings within ${days} days. Review the reasons and decide whether to act.`,
        },
        { rows: [['Hos / Host', name], ['Pembatalan / Cancellations', String(count)], ['Tempoh (hari) / Window (days)', String(days)]] },
        { button: ['Buka hos / Open the host', `${appUrl}/admin/hosts/${str('host_id')}`] },
      ]);
    }
    // A payout to a host: the amount and the transfer's reference, never the bank account.
    case 'host_payout_sent': {
      const amount = typeof data.amount_sen === 'number' ? formatRM(data.amount_sen) : '';
      return done(fmt(e.hostPayoutSubject, { amount }), [
        { p: fmt(e.hostPayoutBody, { name, amount }) },
        { rows: [[e.hostPayoutAmount, amount], [e.hostPayoutReference, str('reference') || '-']] },
        { button: [e.hostPayoutCta, `${appUrl}/host/earnings`] },
        access,
      ]);
    }
    default:
      throw new Error(`Email ${template} needs a booking`);
  }
}
