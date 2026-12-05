import 'server-only';
import { createHash } from 'node:crypto';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { driversReady } from './booking-state';
import { listBookingDrivers } from './drivers';
import { enqueueEmail } from './email/outbox';
import type { Locale } from './i18n/config';
import { formatRM } from './money';
import { renderAgreementPdf } from './pdf';
import { getSettings, localized } from './settings';
import { BUCKETS, uploadPrivate } from './storage';
import { createServiceClient } from './supabase/server';
import { formatDateTime } from './time';
import { placeLabel } from './trip-rules';
import type { Agreement, AgreementTemplate, Booking, BookingDriver, Host, Vehicle, VehicleModel } from './types';

export const AGREEMENT_PLACEHOLDERS = [
  'company_name',
  'host_name',
  'platform_name',
  'booking_reference',
  'renter_name',
  'renter_id_number',
  'vehicle_name',
  'registration_no',
  'pickup_at',
  'return_at',
  'days',
  'daily_rate',
  'rental_total',
  'service_fee',
  'total_paid',
  'deposit',
  'drivers',
  'pickup_area',
  'pickup_place',
  'return_place',
  'delivery_fees',
  'cancellation_terms',
] as const;

/**
 * Template text with LF line endings and no blank lines at either end. Browsers submit a textarea with CRLF,
 * and a body stored with CRLF renders differently on the server and in the browser (a hydration mismatch).
 */
export function normalizeTemplateText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
}

/**
 * What the renter paid beyond the rental, as agreement text. A booking made before the fees has no service fee
 * and its total is the rental total.
 */
export function agreementMoneyValues(booking: Pick<Booking, 'service_fee_sen' | 'total_sen' | 'rental_total_sen'>): { service_fee: string; total_paid: string } {
  return { service_fee: formatRM(booking.service_fee_sen), total_paid: formatRM(booking.total_sen || booking.rental_total_sen) };
}

/**
 * Where the car is handed over, in the agreement's language, and what the renter paid for delivery. A KLIA leg is its
 * terminal and an address leg its address; a booking at the host both ways (every booking made before places) has
 * "RM0" delivery fees.
 */
export function agreementPlaceValues(
  booking: Pick<Booking, 'pickup_place' | 'return_place' | 'pickup_address' | 'return_address' | 'pickup_fee_sen' | 'return_fee_sen'>,
  locale: Locale,
): { pickup_place: string; return_place: string; delivery_fees: string } {
  return {
    pickup_place: placeLabel({ place: booking.pickup_place, address: booking.pickup_address ?? undefined }, locale),
    return_place: placeLabel({ place: booking.return_place, address: booking.return_address ?? undefined }, locale),
    delivery_fees: formatRM(booking.pickup_fee_sen + booking.return_fee_sen),
  };
}

export function renderTemplate(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => (key in values ? values[key] : match)).trim();
}

/**
 * Latest agreement that is awaiting signature or signed (never a superseded one). Never memoized: Next.js
 * shares the result of an identical GET fetch within one render, and a page that calls ensureAgreementCurrent
 * (which reads this before creating one) and then reads it again would otherwise get the stale "none".
 */
export async function getCurrentAgreement(bookingId: string): Promise<Agreement | null> {
  const { data } = await createServiceClient()
    .from('agreements')
    .select('*')
    .eq('booking_id', bookingId)
    .in('status', ['pending_signature', 'signed'])
    .abortSignal(new AbortController().signal)
    .maybeSingle();
  return (data as Agreement) ?? null;
}

/**
 * The booking's agreements (newest first) and the current one, for the renter's agreement page. When there is none yet,
 * or the unsigned one may be stale, it is made current first and then read again afresh: within one page render Next
 * answers a repeated identical read from its request memo, which would still say there is no agreement. So the current
 * one is read with getCurrentAgreement (which opts out), as the booking page does, and the list with `fresh` set.
 */
export async function agreementsForSigning(
  bookingId: string,
  canHaveAgreement: boolean,
  list: (fresh: boolean) => Promise<Agreement[]>,
): Promise<{ agreements: Agreement[]; agreement: Agreement | null }> {
  let agreements = await list(false);
  let agreement = agreements.find((a) => a.status !== 'superseded') ?? null;
  if ((!agreement || agreement.status === 'pending_signature') && canHaveAgreement) {
    // Made lazily in case it was not created at approval time (for example no template was published yet), and remade
    // when the unsigned one is stale (a new template version was published since it was made).
    await ensureAgreementCurrent(bookingId);
    [agreements, agreement] = await Promise.all([list(true), getCurrentAgreement(bookingId)]);
  }
  return { agreements, agreement };
}

export type Loaded = { booking: Booking; drivers: BookingDriver[]; host: Pick<Host, 'legal_name' | 'is_business'>; model: VehicleModel; vehicle: Vehicle };

async function load(bookingId: string): Promise<Loaded | null> {
  const db = createServiceClient();
  const { data: booking } = await db.from('bookings').select('*').eq('id', bookingId).maybeSingle();
  if (!booking) return null;
  const [drivers, { data: model }, { data: vehicle }, { data: host }] = await Promise.all([
    listBookingDrivers(bookingId),
    db.from('vehicle_models').select('*').eq('id', booking.model_id).single(),
    db.from('vehicles').select('*').eq('id', booking.vehicle_id).single(),
    db.from('hosts').select('legal_name, is_business').eq('id', booking.host_id).single(),
  ]);
  if (!model || !vehicle || !host) return null;
  return { booking: booking as Booking, drivers, host, model: model as VehicleModel, vehicle: vehicle as Vehicle };
}

/** Whether a booking is handed over anywhere but at the host, or has a delivery fee. */
function hasPlaces(booking: Booking): boolean {
  return booking.pickup_place !== 'host' || booking.return_place !== 'host' || booking.pickup_fee_sen !== 0 || booking.return_fee_sen !== 0;
}

/**
 * Fingerprint of everything material to the agreement, the host included. A change means a fresh signature.
 * A booking whose deposit is paid online also has its service fee and total in the fingerprint; one made before
 * the fees keeps the fingerprint it always had, so no signed agreement is asked to be signed again. Likewise both
 * places and both delivery fees are in it only for a booking away from the host or with a fee.
 */
export function detailsHash({ booking, drivers, host, vehicle }: Loaded, withHost = true): string {
  const material = {
    ...(withHost ? { host: host.legal_name } : {}),
    vehicle: [vehicle.id, vehicle.registration_no],
    period: [booking.starts_at, booking.ends_at],
    money: [booking.days, booking.daily_rate_sen, booking.rental_total_sen, booking.deposit_sen, ...(booking.deposit_online ? [booking.service_fee_sen, booking.total_sen] : [])],
    drivers: drivers.map((d) => [d.id, d.full_name, d.id_type, d.id_number, d.licence_number]),
    // A booking at the host both ways (every booking made before places) keeps the fingerprint it always had.
    ...(hasPlaces(booking)
      ? { places: [booking.pickup_place, booking.pickup_address, booking.pickup_fee_sen, booking.return_place, booking.return_address, booking.return_fee_sen] }
      : {}),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/**
 * Whether a stored fingerprint still matches the booking. Agreements made before the host's name
 * was part of the fingerprint stay current while the host is the business, whose name they were
 * rendered with, so adding the host does not ask every existing renter to sign again.
 */
function hashIsCurrent(loaded: Loaded, stored: string): boolean {
  return stored === detailsHash(loaded) || (loaded.host.is_business && stored === detailsHash(loaded, false));
}

/** A template as the agreement code reads it. */
export type TemplateChoice = Pick<AgreementTemplate, 'id' | 'locale' | 'version' | 'status' | 'title' | 'body'>;

/** The placeholder only the agreement text for a deposit paid online uses ("paid online: rental, fee and deposit"). */
const TOTAL_PAID = /\{\{\s*total_paid\s*\}\}/;

/**
 * The template an agreement for this booking is made from. A booking whose deposit is paid online gets the
 * published template of its language (or of the first published language). A booking whose deposit is taken in
 * person (made before the fees) must never get the "paid online" text: it gets the newest published or archived
 * template of that language that does not use {{total_paid}}, or the published one when there is none. Drafts are
 * never used. Null when nothing is published.
 */
export function chooseTemplate<T extends TemplateChoice>(templates: T[], booking: Pick<Booking, 'locale' | 'deposit_online'>): T | null {
  const published = templates.filter((t) => t.status === 'published');
  const current = published.find((t) => t.locale === booking.locale) ?? published[0];
  if (!current) return null;
  if (booking.deposit_online) return current;
  const withoutTotal = templates
    .filter((t) => t.locale === current.locale && (t.status === 'published' || t.status === 'archived') && !TOTAL_PAID.test(t.body))
    .sort((a, b) => b.version - a.version);
  return withoutTotal[0] ?? current;
}

/**
 * Whether an agreement still stands for the booking. Changed details always need a new one. An agreement still
 * waiting for a signature must also be made from the template the booking gets now (chooseTemplate), so publishing a
 * new version regenerates the unsigned ones; a signed agreement is never touched by a template change. With no
 * template published, an agreement whose details match is kept.
 */
export function agreementIsCurrent(loaded: Loaded, agreement: Pick<Agreement, 'details_hash' | 'status' | 'template_id'>, template: Pick<AgreementTemplate, 'id'> | null): boolean {
  if (!hashIsCurrent(loaded, agreement.details_hash)) return false;
  if (agreement.status === 'signed' || !template) return true;
  return agreement.template_id === template.id;
}

/** The templates an agreement can be made from: published and archived (drafts are never used). */
async function usableTemplates(): Promise<TemplateChoice[]> {
  const { data } = await createServiceClient().from('agreement_templates').select('id, locale, version, status, title, body').in('status', ['published', 'archived']);
  return (data ?? []) as TemplateChoice[];
}

export type EnsureResult = 'created' | 'unchanged' | 'not_ready' | 'no_template';

/**
 * Makes sure the booking has an agreement that matches its current details.
 * Called after a driver is approved and after any material change, and before
 * an unsigned agreement is shown. When the details differ from the current
 * agreement, or an unsigned one was made from a template the booking no longer
 * gets (a new version was published), that one is kept as superseded and a new
 * version is generated for signature (agreementIsCurrent).
 */
export async function ensureAgreementCurrent(bookingId: string, actor: SessionUser | null = null): Promise<EnsureResult> {
  const db = createServiceClient();
  const loaded = await load(bookingId);
  if (!loaded) return 'not_ready';
  const { booking, drivers, host, model, vehicle } = loaded;
  if (booking.status !== 'confirmed' || !driversReady(booking, drivers)) return 'not_ready';

  const hash = detailsHash(loaded);
  const [current, templates] = await Promise.all([getCurrentAgreement(bookingId), usableTemplates()]);
  const template = chooseTemplate(templates, booking);
  if (current && agreementIsCurrent(loaded, current, template)) return 'unchanged';
  if (!template) return 'no_template';

  const locale: Locale = template.locale;
  const settings = await getSettings();
  const primary = drivers.find((d) => d.is_primary) ?? drivers[0];
  const body = renderTemplate(template.body, {
    // Kept for templates published before the host was named in the agreement.
    company_name: settings.company_name || settings.display_name,
    host_name: host.legal_name,
    platform_name: settings.display_name,
    booking_reference: booking.reference,
    renter_name: primary.full_name,
    renter_id_number: primary.id_number,
    vehicle_name: [model.name, vehicle.notes].filter(Boolean).join(' · '),
    registration_no: vehicle.registration_no || '-',
    pickup_at: formatDateTime(booking.starts_at, locale),
    return_at: formatDateTime(booking.ends_at, locale),
    days: String(booking.days),
    daily_rate: formatRM(booking.daily_rate_sen),
    rental_total: formatRM(booking.rental_total_sen),
    ...agreementMoneyValues(booking),
    deposit: formatRM(booking.deposit_sen),
    drivers: drivers.map((d) => `${d.full_name} (${d.licence_number})`).join('; '),
    pickup_area: vehicle.area || settings.pickup_area,
    ...agreementPlaceValues(booking, locale),
    cancellation_terms: localized(settings, 'cancellation_terms', locale) || '-',
  });

  if (current) await db.from('agreements').update({ status: 'superseded' }).eq('id', current.id);
  const { data: last } = await db.from('agreements').select('version').eq('booking_id', bookingId).order('version', { ascending: false }).limit(1).maybeSingle();
  const version = (last?.version ?? 0) + 1;
  const { data: created, error } = await db
    .from('agreements')
    .insert({ booking_id: bookingId, version, template_id: template.id, locale, title: template.title, rendered_body: body, details_hash: hash })
    .select('id')
    .single();
  // A concurrent call already created the current version: the unique index kept it to one.
  if (error || !created) return 'unchanged';

  await audit({ actor, action: 'agreement.generated', bookingId, entityType: 'agreement', entityId: created.id, metadata: { version, template_version: template.version, locale, replaced: current?.id ?? null } });
  await enqueueEmail({ dedupeKey: `agreement_ready:${bookingId}:v${version}`, to: booking.customer_email, locale: booking.locale, template: 'agreement_ready', bookingId });
  return 'created';
}

export type SignResult = { ok: true } | { ok: false; code: 'errStale' | 'errFailed' };

/**
 * Records the renter's acceptance: signer identity, server timestamp, the
 * drawn signature and a PDF of exactly what was shown. The stored PDF is the
 * single copy both the renter and the admin download.
 */
export async function signAgreement(input: {
  agreementId: string;
  user: SessionUser;
  signerName: string;
  signaturePng: Uint8Array;
  ip: string | null;
  userAgent: string | null;
}): Promise<SignResult> {
  const db = createServiceClient();
  const { data } = await db.from('agreements').select('*').eq('id', input.agreementId).maybeSingle();
  const agreement = data as Agreement | null;
  if (!agreement || agreement.status !== 'pending_signature') return { ok: false, code: 'errStale' };

  const loaded = await load(agreement.booking_id);
  if (!loaded || loaded.booking.renter_id !== input.user.id) return { ok: false, code: 'errFailed' };
  // Details changed, or a new template version was published, while the page was open: do not sign a stale version.
  if (!agreementIsCurrent(loaded, agreement, chooseTemplate(await usableTemplates(), loaded.booking))) {
    await ensureAgreementCurrent(agreement.booking_id);
    return { ok: false, code: 'errStale' };
  }

  const signedAt = new Date();
  const locale = agreement.locale;
  const L = (bm: string, en: string) => (locale === 'en' ? en : bm);
  let pdf: Uint8Array;
  try {
    pdf = await renderAgreementPdf({
      title: agreement.title,
      subtitle: `${loaded.booking.reference} · ${L('Versi', 'Version')} ${agreement.version}`,
      body: agreement.rendered_body,
      signature: {
        heading: L('Tandatangan Penyewa', 'Renter signature'),
        image: input.signaturePng,
        rows: [
          [L('Nama', 'Name'), input.signerName],
          [L('Emel disahkan', 'Verified email'), input.user.email],
          [L('Ditandatangani pada', 'Signed at'), `${formatDateTime(signedAt, locale)} (Asia/Kuala_Lumpur) · ${signedAt.toISOString()}`],
          [L('Rujukan tempahan', 'Booking reference'), loaded.booking.reference],
          [L('ID dokumen', 'Document ID'), `${agreement.id} v${agreement.version}`],
        ],
        footer: L(
          'Ditandatangani secara elektronik. Penandatangan mengesahkan telah membaca dan bersetuju dengan perjanjian ini. Masa direkodkan oleh pelayan.',
          'Signed electronically. The signer confirmed they had read and agreed to this agreement. The time was recorded by the server.',
        ),
      },
    });
  } catch {
    return { ok: false, code: 'errFailed' };
  }

  const base = `${agreement.booking_id}/${agreement.id}`;
  const signaturePath = `${base}-signature.png`;
  const pdfPath = `${base}.pdf`;
  try {
    await uploadPrivate(BUCKETS.agreements, signaturePath, input.signaturePng, 'image/png');
    await uploadPrivate(BUCKETS.agreements, pdfPath, pdf, 'application/pdf');
  } catch {
    return { ok: false, code: 'errFailed' };
  }

  const { data: updated } = await db
    .from('agreements')
    .update({
      status: 'signed',
      signed_at: signedAt.toISOString(),
      signer_user_id: input.user.id,
      signer_name: input.signerName,
      signer_email: input.user.email,
      signer_ip: input.ip,
      signer_user_agent: input.userAgent?.slice(0, 300) ?? null,
      signature_path: signaturePath,
      pdf_path: pdfPath,
    })
    .eq('id', agreement.id)
    .eq('status', 'pending_signature')
    .select('id');
  if (!updated?.length) return { ok: false, code: 'errStale' };

  await audit({ actor: input.user, action: 'agreement.signed', bookingId: agreement.booking_id, entityType: 'agreement', entityId: agreement.id, metadata: { version: agreement.version } });
  const key = `${agreement.booking_id}:v${agreement.version}`;
  await enqueueEmail({ dedupeKey: `ready_for_pickup:${key}`, to: loaded.booking.customer_email, locale: loaded.booking.locale, template: 'ready_for_pickup', bookingId: agreement.booking_id });
  await enqueueEmail({ dedupeKey: `admin_agreement_signed:${key}`, to: 'admin', locale: 'ms', template: 'admin_agreement_signed', bookingId: agreement.booking_id });
  return { ok: true };
}
