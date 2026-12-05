import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AdminForm } from '@/components/admin/AdminForm';
import { Disclosure, Empty, PageTitle, Row, Section, StatusTag } from '@/components/admin/ui';
import { HandoverPanel } from '@/components/HandoverPanel';
import { RequestPanel } from '@/components/RequestPanel';
import { TripPlaces } from '@/components/TripPlaces';
import { actorEmails, loadBooking } from '@/lib/admin/data';
import type { FormState, Msg } from '@/lib/admin/form';
import {
  AGREEMENT_STATUS,
  ATTENTION_REASON,
  BOOKING_STATUS,
  DEPOSIT_KIND,
  DEPOSIT_STATUS,
  DOCUMENT_KIND,
  DRIVER_STATUS,
  PAYMENT_STATUS,
  refundPurposeLabel,
  REFUND_STATUS,
  RENTAL_STATUS,
  REQUEST_KIND,
  REQUEST_STATUS,
} from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { bookingStatusKey, holdReleasable, isPaid, licenceCovers, missingDocuments } from '@/lib/booking-state';
import { previewCancellation, type CancellationPreview } from '@/lib/cancellation';
import { describePolicy, type CancelBy } from '@/lib/cancellation-rules';
import { canMarkNoShow, noShowFrom } from '@/lib/deadlines';
import { depositLeft, readHoldReasons } from '@/lib/deposit';
import { readHandoverNotes } from '@/lib/handover-notes';
import { PICKUP_BLOCKER_MESSAGE, expiredPapers } from '@/lib/handover-rules';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { refundable } from '@/lib/refunds';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDate, formatDateTime, klDateKey, toKlLocal } from '@/lib/time';
import type { LedgerEntry, Vehicle } from '@/lib/types';
import {
  answerRequestAction,
  awardDeductionAction,
  cancelBookingAction,
  cashPaymentAction,
  decideRequestAction,
  confirmHandoverAction,
  depositAction,
  holdDepositAction,
  markNoShowAction,
  moveBookingAction,
  refundAction,
  refundRefusedHandoverAction,
  releaseDepositAction,
  releaseHoldAction,
  saveHandoverAction,
} from './actions';

/** Who or what cancelled a booking, as the settlement treated it. */
const CANCELLED_BY: Record<CancelBy, Msg> = {
  renter: ['Dibatalkan oleh penyewa', 'Cancelled by the renter'],
  host: ['Dibatalkan oleh hos', 'Cancelled by the host'],
  admin_policy: ['Admin (ikut peraturan kereta)', 'Admin (the car’s rule)'],
  admin_full: ['Admin (bayaran balik penuh)', 'Admin (full refund)'],
  no_show: ['Penyewa tidak hadir', 'Renter did not show up'],
  deadline: ['Tarikh akhir tidak dipenuhi', 'Deadline missed'],
  expired_papers: ['Dokumen kereta tamat', 'Car papers expired'],
};

export default async function AdminBookingPage({ params }: PageProps<'/admin/bookings/[id]'>) {
  const { id } = await params;
  await requireAdmin(`/admin/bookings/${id}`);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const locale = await getLocale();
  const L = pick(locale);
  const bundle = await loadBooking(id);
  if (!bundle) notFound();
  const { booking, model, vehicle, drivers, documents, agreements, currentAgreement, payments, refunds, requests, handovers, handoverPhotos, deposits, state } = bundle;

  const db = createServiceClient();
  const [{ data: unitRows }, { data: hostRow }, { data: ledgerRows }, holdReasons, handoverNotes] = await Promise.all([
    db.from('vehicles').select('*, vehicle_models(name)').eq('active', true).order('created_at'),
    db.from('hosts').select('id, is_business, display_name, legal_name').eq('id', booking.host_id).maybeSingle(),
    db.from('host_ledger').select('kind, amount_sen, idempotency_key, payout_id').eq('booking_id', booking.id),
    // Why the deposit is held back: in the hold's audit entry only, never on the booking (the renter reads it).
    booking.deposit_hold ? readHoldReasons([booking.id]).catch(() => null) : Promise.resolve(null),
    // The host's notes on the handover: kept apart from the booking, whose every column the renter reads.
    readHandoverNotes(booking.id, db).catch(() => ({ refused: null, problem: null })),
  ]);
  const holdReason = holdReasons?.get(booking.id)?.reason ?? null;
  const units = (unitRows ?? []) as (Vehicle & { vehicle_models: { name: string } | null })[];
  // A community host earns the rental less the commission, and may be given a deposit deduction; the business keeps both.
  const community = !!hostRow && !hostRow.is_business;
  const ledger = (ledgerRows ?? []) as Pick<LedgerEntry, 'kind' | 'amount_sen' | 'idempotency_key' | 'payout_id'>[];
  const earning = ledger.find((e) => e.kind === 'earning');
  const awardOf = (deductionId: string) => ledger.find((e) => e.idempotency_key === `award:${deductionId}`);
  const emails = await actorEmails([...handovers.map((h) => h.recorded_by), ...deposits.map((d) => d.recorded_by), ...bundle.audit.map((a) => a.actor_id)]);
  const who = (userId: string | null) => (userId ? (emails.get(userId) ?? L('admin', 'admin')) : L('sistem', 'system'));

  const paidTotal = payments.filter((p) => p.status === 'succeeded').reduce((sum, p) => sum + p.amount_sen, 0);
  const refundCommitted = refunds.filter((r) => r.status !== 'failed').reduce((sum, r) => sum + r.amount_sen, 0);
  const refundedAll = refunds.filter((r) => r.status === 'succeeded').reduce((sum, r) => sum + r.amount_sen, 0);
  // Each part of the payment is refunded on its own, and never more in all than was received.
  const left = refundable(booking, refunds, deposits);
  const refundLeft = Math.min(left.rental + left.serviceFee + left.deposit, Math.max(0, paidTotal - refundCommitted));
  const purposeOptions = (
    [
      ['rental', left.rental],
      ['service_fee', left.serviceFee],
      ['deposit', left.deposit],
    ] as const
  )
    .filter(([, sen]) => sen > 0)
    .map(([purpose, sen]) => ({ value: purpose, label: `${L(...refundPurposeLabel(purpose, booking))} (${L('maks', 'max')} ${formatRM(sen)})` }));
  const collected = deposits.filter((d) => d.kind === 'collected').reduce((s, d) => s + d.amount_sen, 0);
  const deducted = deposits.filter((d) => d.kind === 'deduction').reduce((s, d) => s + d.amount_sen, 0);
  const returned = deposits.filter((d) => d.kind === 'returned').reduce((s, d) => s + d.amount_sen, 0);
  const held = collected - deducted - returned;
  const collectInPerson = !booking.deposit_online && collected === 0;
  // An online deposit goes back by refund once the car is back, unless it is held back.
  const onlineHeld = booking.deposit_online && booking.deposit_status === 'collected';
  const depositRefundsPending = refunds.filter((r) => r.purpose === 'deposit' && r.status === 'pending').reduce((s, r) => s + r.amount_sen, 0);
  const depositToReturn = depositLeft(booking.deposit_sen, deducted, returned, depositRefundsPending);
  const hidden = (form: string, extra: Record<string, string> = {}) => ({ booking_id: booking.id, form_id: `${form}-`, ...extra });

  // Exactly what still blocks handing over the keys.
  const missing: string[] = [];
  if (booking.status !== 'confirmed') missing.push(L('Tempahan belum disahkan', 'Booking is not confirmed'));
  if (!isPaid(booking)) missing.push(L('Caj sewa belum dibayar', 'Rental charge is not paid'));
  if (drivers.length === 0) missing.push(L('Tiada pemandu', 'No driver on the booking'));
  for (const d of drivers.filter((x) => x.status !== 'approved')) {
    missing.push(`${L('Pemandu belum diluluskan', 'Driver not approved')}: ${d.full_name || '-'}`);
  }
  for (const d of drivers.filter((x) => x.status === 'approved' && !licenceCovers(x, booking.ends_at))) {
    missing.push(`${L('Lesen tamat sebelum tarikh pulang', 'Licence ends before the return date')}: ${d.full_name || '-'}`);
  }
  if (!currentAgreement) missing.push(L('Perjanjian belum dijana', 'Agreement not generated'));
  else if (currentAgreement.status !== 'signed') missing.push(L('Perjanjian semasa belum ditandatangani', 'Current agreement is not signed'));
  for (const paper of vehicle ? expiredPapers(vehicle, klDateKey(new Date())) : []) missing.push(L(...PICKUP_BLOCKER_MESSAGE[paper]));

  const canChange = booking.status === 'confirmed' && booking.rental_status === 'not_started';
  // A booking stuck pending payment (not a request still within its window) can have its hold released by hand.
  const releasable = holdReleasable(booking);

  // What cancelling now would give back under each choice, as cancelBooking works it out; shown before the admin confirms.
  const [byRule, byFull] = canChange
    ? await Promise.all([previewCancellation(booking.id, 'admin_policy'), previewCancellation(booking.id, 'admin_full')])
    : [null, null];
  // A renter who has not come: markable once the wait has passed; a handover the host refused may be settled at once, as a no-show or in full.
  const waitMinutes = canChange ? (await getSettings()).no_show_wait_minutes : 0;
  const refused = canChange && !!booking.handover_refused_at;
  const noShowOpen = canChange && (refused || canMarkNoShow(booking, new Date(), waitMinutes));
  const noShowPreview = noShowOpen ? await previewCancellation(booking.id, 'no_show') : null;
  const refusedFullPreview = refused ? byFull : null;
  const refundText = (preview: CancellationPreview | { ok: false } | null) =>
    preview?.ok
      ? `${L(...refundPurposeLabel('rental', booking)).toLowerCase()} ${formatRM(preview.refunds.rentalSen)}, ${L('caj perkhidmatan', 'service fee')} ${formatRM(preview.refunds.serviceFeeSen)}, ${L('deposit', 'deposit')} ${formatRM(preview.refunds.depositSen)} = ${formatRM(preview.refunds.totalSen)}`
      : '';
  const cancelChoices = [
    { value: '', label: L('Pilih…', 'Choose…') },
    {
      value: 'admin_policy',
      label: `${L('Ikut peraturan kereta', 'Apply the car’s rule')}${byRule?.ok ? ` (${byRule.outcome.refundPct}%): ${refundText(byRule)}` : ''}`,
    },
    { value: 'admin_full', label: `${L('Bayaran balik penuh', 'Full refund')}${byFull?.ok ? `: ${refundText(byFull)}` : ''}` },
  ];

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={booking.reference}>
        <Link href="/admin/bookings" className="btn-plain text-sm underline">
          ← {L('Semua tempahan', 'All bookings')}
        </Link>
      </PageTitle>

      {booking.payment_status === 'needs_attention' && (
        <p role="alert" className="notice notice-danger font-semibold">
          {booking.attention_reason && ATTENTION_REASON[booking.attention_reason] ? L(...ATTENTION_REASON[booking.attention_reason]) : L('Bayaran perlu perhatian.', 'This payment needs attention.')}
        </p>
      )}

      {booking.handover_refused_at && (
        <p role="alert" className="notice notice-danger font-semibold">
          {L('Kereta tidak dapat diserahkan kepada penyewa.', 'The car could not be handed over to the renter.')}{' '}
          <a href="#handover" className="underline">{L('Lihat sebab dan putuskan langkah seterusnya.', 'See why and decide what happens next.')}</a>
        </p>
      )}

      {refused && (
        <Section id="refused" title={L('Penyerahan ditolak: putuskan', 'Handover refused: decide')}>
          <p className="mb-3 text-sm">
            {L(
              'Pilih bagaimana tempahan ini diselesaikan. Jumlah di bawah dipaparkan dahulu dan disemak semula sebelum apa-apa dibatalkan.',
              'Choose how this booking is settled. The amounts below are shown first and checked again before anything is cancelled.',
            )}
          </p>
          <div className="space-y-4">
            <UnattendedChoiceForm
              testId="refused-no-show"
              heading={L('Kira sebagai tidak hadir', 'Treat as a no-show')}
              intro={L('Tempahan dibatalkan di bawah peringkat terakhir peraturan kereta; hos mendapat bahagian sewa yang dikekalkan.', 'The booking is cancelled under the last tier of the car’s rule; the host earns the part of the rental that is kept.')}
              preview={noShowPreview}
              action={markNoShowAction}
              bookingId={booking.id}
              submitLabel={L('Kira sebagai tidak hadir', 'Treat as a no-show')}
              confirmText={L('Kira penyewa sebagai tidak hadir dan batalkan tempahan?', 'Treat the renter as a no-show and cancel the booking?')}
              L={L}
            />
            <UnattendedChoiceForm
              testId="refused-full"
              heading={L('Bayaran balik penuh', 'Full refund')}
              intro={L('Tempahan dibatalkan dan semuanya dipulangkan kepada penyewa; hos tidak mendapat apa-apa.', 'The booking is cancelled and everything goes back to the renter; the host earns nothing.')}
              preview={refusedFullPreview}
              action={refundRefusedHandoverAction}
              bookingId={booking.id}
              submitLabel={L('Bayaran balik penuh', 'Full refund')}
              confirmText={L('Batalkan tempahan dan pulangkan semuanya kepada penyewa?', 'Cancel the booking and refund everything to the renter?')}
              L={L}
            />
          </div>
        </Section>
      )}

      {booking.approval_status !== 'not_required' && (
        <Section id="request" title={L('Permintaan tempahan', 'Booking request')}>
          <RequestPanel booking={booking} action={answerRequestAction} L={L} locale={locale} testId="admin-request" />
        </Section>
      )}

      <Section id="status" title={L('Status', 'Status')} aside={state.readyForPickup && booking.rental_status === 'not_started' ? <span className="tag tag-live">{L('Sedia untuk diambil', 'Ready for pickup')}</span> : undefined}>
        <dl>
          <Row label={L('Tempahan', 'Booking')}><StatusTag status={bookingStatusKey(booking)} labels={BOOKING_STATUS} L={L} /></Row>
          <Row label={L('Bayaran', 'Payment')}><StatusTag status={booking.payment_status} labels={PAYMENT_STATUS} L={L} /></Row>
          <Row label={L('Semakan pemandu', 'Driver verification')}>
            {drivers.length === 0 ? '-' : state.allApproved ? <span className="tag tag-live">{L('Semua diluluskan', 'All approved')}</span> : <span className="tag tag-warn">{`${drivers.filter((d) => d.status === 'approved' && licenceCovers(d, booking.ends_at)).length}/${drivers.length} ${L('diluluskan', 'approved')}`}</span>}
          </Row>
          <Row label={L('Perjanjian', 'Agreement')}>
            {currentAgreement ? <StatusTag status={currentAgreement.status} labels={AGREEMENT_STATUS} L={L} /> : <span className="tag">{L('Belum dijana', 'Not generated')}</span>}
          </Row>
          <Row label={L('Sewaan', 'Rental')}><StatusTag status={booking.rental_status} labels={RENTAL_STATUS} L={L} /></Row>
          <Row label={L('Deposit keselamatan', 'Security deposit')}><StatusTag status={booking.deposit_status} labels={DEPOSIT_STATUS} L={L} /></Row>
        </dl>
      </Section>

      <Section id="renter" title={L('Penyewa', 'Renter')}>
        <dl>
          <Row label={L('Nama', 'Name')}>{booking.customer_name}</Row>
          <Row label={L('Emel', 'Email')}><a className="underline" href={`mailto:${booking.customer_email}`}>{booking.customer_email}</a></Row>
          <Row label={L('Telefon', 'Phone')}><a className="underline" href={`tel:${booking.customer_phone.replace(/[^+\d]/g, '')}`}>{booking.customer_phone || '-'}</a></Row>
          <Row label={L('Bahasa', 'Language')}>{booking.locale === 'en' ? 'English' : 'Bahasa Melayu'}</Row>
          <Row label={L('Sumber', 'Source')}>{booking.source === 'manual' ? L('Manual (admin)', 'Manual (admin)') : L('Laman web', 'Website')}</Row>
          <Row label={L('Akaun disahkan', 'Verified account')}>{booking.renter_id ? L('Ya', 'Yes') : L('Belum log masuk', 'Has not signed in yet')}</Row>
        </dl>
      </Section>

      <Section id="rental" title={L('Tarikh dan kereta', 'Dates and vehicle')}>
        <dl>
          <Row label={L('Ambil', 'Pickup')}>{formatDateTime(booking.starts_at, locale)}</Row>
          <Row label={L('Pulang', 'Return')}>{formatDateTime(booking.ends_at, locale)}</Row>
          <Row label={L('Tempoh', 'Duration')}>{booking.days} {L('hari', 'day(s)')}</Row>
          <Row label={L('Model', 'Model')}>{model?.name ?? '-'}</Row>
          <Row label={L('Unit', 'Unit')}>{vehicle ? `${vehicle.label || '-'} · ${vehicle.registration_no || L('tiada no. pendaftaran', 'no registration no.')}` : '-'}</Row>
        </dl>
        {canChange && (
          <>
            <Disclosure summary={L('Pindah tarikh atau kereta', 'Move dates or car')}>
              <p className="field-hint mb-3">
                {L('Konflik disemak dahulu dan dipaparkan sebelum apa-apa diubah. Harga asal dikekalkan. Jika perjanjian sudah ditandatangani, penyewa perlu menandatangani versi baharu.', 'Conflicts are checked first and shown before anything changes. The original price is kept. If the agreement was signed, the renter must sign a new version.')}
              </p>
              <AdminForm
                action={moveBookingAction}
                hidden={hidden('move')}
                submitLabel={L('Semak dan pindah', 'Check and move')}
                confirm={L('Pindahkan tempahan ini ke tarikh/kereta berikut?', 'Move this booking to the following dates/car?')}
                confirmFields={['vehicle_id', 'from', 'to']}
                fields={[
                  { name: 'vehicle_id', label: L('Kereta', 'Car'), type: 'select', required: true, defaultValue: booking.vehicle_id, options: units.map((u) => ({ value: u.id, label: `${u.vehicle_models?.name ?? ''} · ${u.label} ${u.registration_no}`.trim() })) },
                  { name: 'from', label: L('Ambil baharu', 'New pickup'), type: 'datetime-local', required: true, defaultValue: toKlLocal(booking.starts_at) },
                  { name: 'to', label: L('Pulang baharu', 'New return'), type: 'datetime-local', required: true, defaultValue: toKlLocal(booking.ends_at) },
                ]}
              />
            </Disclosure>
            {!refused && (
              <Disclosure summary={L('Penyewa tidak hadir', 'Renter did not show up')}>
                {noShowPreview?.ok ? (
                  <UnattendedChoiceForm
                    testId="no-show"
                    heading=""
                    intro={L('Tempahan dibatalkan di bawah peringkat terakhir peraturan kereta; hos mendapat bahagian sewa yang dikekalkan.', 'The booking is cancelled under the last tier of the car’s rule; the host earns the part of the rental that is kept.')}
                    preview={noShowPreview}
                    action={markNoShowAction}
                    bookingId={booking.id}
                    submitLabel={L('Tandakan tidak hadir', 'Mark as no-show')}
                    confirmText={L('Tandakan penyewa tidak hadir dan batalkan tempahan?', 'Mark the renter as not having shown up and cancel the booking?')}
                    L={L}
                  />
                ) : (
                  <p className="text-sm text-muted" data-testid="no-show-wait">
                    {L(
                      `Penyewa boleh ditanda tidak hadir selepas ${formatDateTime(noShowFrom(new Date(booking.starts_at), waitMinutes), 'ms')}.`,
                      `The renter can be marked a no-show after ${formatDateTime(noShowFrom(new Date(booking.starts_at), waitMinutes), 'en')}.`,
                    )}
                  </p>
                )}
              </Disclosure>
            )}
            <Disclosure summary={L('Batalkan tempahan', 'Cancel booking')}>
              {byRule?.ok && (
                <div className="mb-3 text-sm" data-testid="admin-cancel-rule">
                  <p className="font-semibold">{L('Peraturan pembatalan kereta ini', 'This car’s cancellation rule')}</p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5">
                    {describePolicy(byRule.policy, locale).map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                  <p className="field-hint mt-2">
                    {L(
                      'Caj perkhidmatan hanya dipulangkan bersama bayaran balik penuh. Bayaran balik dibuat sebaik tempahan dibatalkan; deposit yang dibayar online dipulangkan dengan sendirinya.',
                      'The service fee comes back only with a full refund. The refunds are made as soon as the booking is cancelled; a deposit paid online is returned automatically.',
                    )}
                  </p>
                </div>
              )}
              <AdminForm
                action={cancelBookingAction}
                hidden={hidden('cancel')}
                danger
                submitLabel={L('Batalkan tempahan', 'Cancel booking')}
                confirm={L(
                  'Batalkan tempahan ini dan lepaskan tarikhnya? Bayaran balik dibuat serta-merta dengan jumlah di bawah dan penyewa serta hos dimaklumkan.',
                  'Cancel this booking and release its dates? The refunds are made now, with the amounts below, and the renter and the host are told.',
                )}
                confirmFields={['choice', 'reason']}
                fields={[
                  { name: 'choice', label: L('Cara membatalkan', 'How to cancel'), type: 'select', required: true, options: cancelChoices },
                  { name: 'reason', label: L('Sebab (dipaparkan kepada penyewa)', 'Reason (shown to the renter)'), type: 'textarea', required: true },
                ]}
              />
            </Disclosure>
          </>
        )}
        {releasable && (
          <Disclosure summary={L('Lepaskan tempahan sementara', 'Release hold')}>
            <p className="field-hint mb-3" data-testid="release-hold-note">
              {L(
                'Tempahan ini masih menunggu bayaran dan memegang tarikh kereta. Lepaskannya untuk mengosongkan tarikh itu: tempahan menjadi tamat tempoh dan bayaran yang masih terbuka ditutup. Tiada wang dipindahkan; bayaran yang telah diterima kekal di bawah Bayaran untuk dipulangkan. Pastikan tiada bayaran yang masih dalam perjalanan.',
                'This booking is still waiting for payment and holds the car’s dates. Release it to free them: the booking becomes expired and any payment still open is closed. No money moves; a payment already received stays under Payment to be refunded. Make sure no payment is still on its way.',
              )}
            </p>
            <AdminForm
              action={releaseHoldAction}
              hidden={hidden('release-hold')}
              fields={[]}
              danger
              submitLabel={L('Lepaskan tempahan sementara', 'Release hold')}
              confirm={L(
                'Lepaskan tempahan sementara ini dan kosongkan tarikh kereta? Tempahan akan tamat tempoh. Tiada wang dipulangkan.',
                'Release this hold and free the car’s dates? The booking will expire. No money is returned.',
              )}
            />
          </Disclosure>
        )}
        {booking.status === 'cancelled' && (
          <p className="notice mt-3 text-sm">
            {L('Dibatalkan', 'Cancelled')} {booking.cancelled_at ? formatDateTime(booking.cancelled_at, locale) : ''}
            {booking.cancellation_reason ? ` · ${booking.cancellation_reason}` : ''}
          </p>
        )}
        {booking.status === 'cancelled' && booking.cancellation_outcome && (
          <p className={`notice mt-2 text-sm ${booking.cancellation_settled_at ? '' : 'notice-warn font-semibold'}`} data-testid="cancellation-settlement">
            {L(...CANCELLED_BY[booking.cancellation_outcome.by])} · {L('bayaran balik sewa', 'rental refund')} {booking.cancellation_outcome.refundPct}% ·{' '}
            {booking.cancellation_settled_at ? L('Wang telah diselesaikan', 'Money settled') : L('Wang belum diselesaikan; tugas berjadual mencuba lagi', 'Money not settled yet; the scheduled task keeps trying')}
          </p>
        )}
      </Section>

      {/* The admin always sees the renter's address. */}
      <Section id="places" title={L('Tempat ambil dan pulang', 'Pickup and return places')}>
        <TripPlaces trip={booking} L={L} locale={locale} />
      </Section>

      <Section id="payment" title={L('Bayaran', 'Payment')}>
        <dl>
          <Row label={L('Sewa', 'Rental')}>{formatRM(booking.rental_total_sen)}</Row>
          {booking.service_fee_sen > 0 && (
            <Row label={`${L('Caj perkhidmatan', 'Service fee')} (${booking.service_fee_pct}%)`}>{formatRM(booking.service_fee_sen)}</Row>
          )}
          {(booking.pickup_fee_sen ?? 0) + (booking.return_fee_sen ?? 0) > 0 && (
            <Row label={L('Penghantaran dan pengambilan', 'Delivery and collection')}>
              {formatRM((booking.pickup_fee_sen ?? 0) + (booking.return_fee_sen ?? 0))}
              <span className="block text-sm text-muted">
                {L('Ambil', 'Pickup')} {formatRM(booking.pickup_fee_sen ?? 0)} · {L('Pulang', 'Return')} {formatRM(booking.return_fee_sen ?? 0)}
              </span>
            </Row>
          )}
          {booking.deposit_online && booking.deposit_sen > 0 && (
            <Row label={L('Deposit boleh dipulangkan', 'Refundable deposit')}>{formatRM(booking.deposit_sen)}</Row>
          )}
          <Row label={L('Jumlah bayaran', 'Total payment')}>{formatRM(booking.total_sen)}</Row>
          {community && (
            <>
              <Row label={`${L('Komisen', 'Commission')} (${booking.commission_pct}%)`}>{formatRM(booking.commission_sen)}</Row>
              <Row label={`${L('Pendapatan hos', 'Host earnings')} · ${hostRow.display_name || hostRow.legal_name}`}>
                <span data-testid="host-earning">
                  {formatRM(booking.host_earnings_sen)}{' '}
                  {earning ? (
                    <span className={earning.payout_id ? 'tag tag-live' : 'tag'}>{earning.payout_id ? L('Dibayar', 'Paid out') : L('Dalam lejar hos', 'In the host ledger')}</span>
                  ) : (
                    <span className="tag">{L('Selepas kereta dipulangkan', 'After the car is returned')}</span>
                  )}
                </span>
              </Row>
            </>
          )}
          <Row label={L('Diterima', 'Received')}>{formatRM(paidTotal)}</Row>
          <Row label={L('Dipulangkan', 'Refunded')}>{formatRM(refundedAll)}</Row>
          <Row label={L('Diterima bersih', 'Net received')}>{formatRM(paidTotal - refundedAll)}</Row>
        </dl>
        <p className="field-hint">{L('Jumlah diterima termasuk caj perkhidmatan dan deposit. Deposit dipegang untuk penyewa dan direkodkan di bahagian Deposit di bawah.', 'The amount received includes the service fee and the deposit. The deposit is held for the renter and recorded in the Deposit section below.')}</p>

        <h3 className="mt-4 font-bold">{L('Rekod bayaran', 'Payment records')}</h3>
        {payments.length === 0 && <Empty>{L('Tiada rekod bayaran.', 'No payment records.')}</Empty>}
        {payments.map((p) => (
          <dl key={p.id} className="mt-2 rounded-xl border border-line-soft px-3 text-sm">
            <Row label={L('Pembekal', 'Provider')}>
              {p.provider === 'manual' ? L('Luar talian', 'Offline') : p.provider === 'billplz' ? 'Billplz' : 'Stripe'} {p.provider !== 'manual' && <span className={p.livemode ? 'tag tag-live' : 'tag tag-warn'}>{p.livemode ? 'LIVE' : 'TEST'}</span>}
            </Row>
            <Row label={L('Status', 'Status')}>{p.status}</Row>
            <Row label={L('Jumlah', 'Amount')}>{formatRM(p.amount_sen)}</Row>
            {p.method && <Row label={L('Kaedah', 'Method')}>{p.method}</Row>}
            {p.paid_at && <Row label={L('Dibayar pada', 'Paid at')}>{formatDateTime(p.paid_at, locale)}</Row>}
            {p.checkout_session_id && <Row label="Checkout session"><code className="text-xs break-all">{p.checkout_session_id}</code></Row>}
            {p.payment_intent_id && <Row label="Payment intent"><code className="text-xs break-all">{p.payment_intent_id}</code></Row>}
            {p.note && <Row label={L('Nota', 'Note')}>{p.note}</Row>}
            {p.receipt_url && <Row label={L('Resit', 'Receipt')}><a className="underline" href={p.receipt_url} target="_blank" rel="noreferrer">{L('Buka resit', 'Open receipt')}</a></Row>}
          </dl>
        ))}

        {booking.source === 'manual' && booking.status === 'confirmed' && booking.payment_status === 'unpaid' && (
          <Disclosure summary={L('Rekod bayaran tunai', 'Record cash payment')}>
            <p className="field-hint">
              {L(
                'Hanya untuk tempahan yang ditambah secara manual sebelum semua tempahan dibuat melalui laman ini.',
                'Only for a booking that was added by hand before every booking went through the site.',
              )}
            </p>
            <AdminForm
              action={cashPaymentAction}
              hidden={hidden('cash')}
              submitLabel={L('Rekod bayaran tunai', 'Record cash payment')}
              confirm={L('Rekod bayaran sewa ini sebagai diterima secara tunai?', 'Record this rental payment as received in cash?')}
              confirmFields={['amount']}
              fields={[
                { name: 'amount', label: L('Jumlah diterima (RM)', 'Amount received (RM)'), required: true, inputMode: 'decimal', defaultValue: (booking.rental_total_sen / 100).toFixed(2) },
                { name: 'note', label: L('Nota', 'Note') },
              ]}
            />
          </Disclosure>
        )}

        <h3 className="mt-4 font-bold">{L('Bayaran balik', 'Refunds')}</h3>
        {refunds.length === 0 && <Empty>{L('Tiada bayaran balik.', 'No refunds.')}</Empty>}
        {refunds.map((r) => (
          <div key={r.id} className="row-line text-sm">
            <span>
              {formatDateTime(r.created_at, locale)} · {L(...refundPurposeLabel(r.purpose, booking))}
              <span className="block text-muted">{r.reason}</span>
              {r.transfer_reference && <span className="block text-xs text-muted">{L('Rujukan pindahan', 'Transfer reference')}: {r.transfer_reference}</span>}
              {r.provider_refund_id && <code className="block text-xs break-all text-muted">{r.provider_refund_id}</code>}
              {r.failure_reason && <span className="block text-danger">{r.failure_reason}</span>}
            </span>
            <span>
              {formatRM(r.amount_sen)}
              <br />
              <StatusTag status={r.status} labels={REFUND_STATUS} L={L} />
            </span>
          </div>
        ))}
        {refundLeft > 0 && purposeOptions.length > 0 && (
          <Disclosure summary={`${L('Buat bayaran balik', 'Issue a refund')} (${L('baki', 'up to')} ${formatRM(refundLeft)})`} open={booking.payment_status === 'needs_attention'}>
            <AdminForm
              action={refundAction}
              hidden={hidden('refund', { idempotency_key: crypto.randomUUID() })}
              danger
              submitLabel={L('Semak bayaran balik', 'Review refund')}
              confirm={L('Wang akan dipulangkan kepada pelanggan. Tindakan ini tidak boleh dibatalkan.', 'Money will be returned to the customer. This cannot be undone.')}
              confirmFields={['purpose', 'amount', 'reason']}
              fields={[
                { name: 'purpose', label: L('Bayaran balik untuk', 'Refund of'), type: 'select', required: true, defaultValue: purposeOptions[0].value, options: purposeOptions },
                {
                  name: 'amount',
                  label: L('Jumlah bayaran balik (RM)', 'Refund amount (RM)'),
                  required: true,
                  inputMode: 'decimal',
                  hint: L('Tidak melebihi baki bahagian yang dipilih. Bayaran Billplz atau tunai dipulangkan melalui pindahan bank.', 'No more than what is left of the part chosen. A Billplz or cash payment is returned by bank transfer.'),
                },
                { name: 'reason', label: L('Sebab (dipaparkan kepada penyewa)', 'Reason (shown to the renter)'), type: 'textarea', required: true, rows: 2 },
                // A returned community booking whose earning is recorded: a rental refund comes off what the host earned.
                ...(community && booking.rental_status === 'returned' && earning
                  ? [
                      {
                        name: 'deduct_from_host',
                        label: L('Tolak daripada pendapatan hos', 'Deduct from the host’s earning'),
                        type: 'checkbox' as const,
                        defaultValue: 'on',
                        hint:
                          L(
                            `Untuk bayaran balik sewa sahaja: pendapatan hos dikurangkan sebanyak bayaran balik tolak komisen (${Number(booking.commission_pct ?? 0)}%). Jika pendapatan sudah dibayar kepada hos, jumlah itu ditolak daripada bayaran seterusnya. Bayaran balik deposit atau caj perkhidmatan tidak mengubah pendapatan hos.`,
                            `For a rental refund only: the host’s earning is reduced by the refund less the commission (${Number(booking.commission_pct ?? 0)}%). If the earning was already paid out to the host, that amount is taken off the next payout. A deposit or service fee refund never changes the host’s earning.`,
                          ) +
                          (booking.pickup_fee_sen + booking.return_fee_sen > 0
                            ? L(
                                ' Bayaran balik dikira terhadap sewa dahulu; bahagian yang melebihi sewa ialah caj penghantaran, yang ditolak sepenuhnya.',
                                ' A refund counts against the rental first; any part beyond the rental is delivery fees, which come off in full.',
                              )
                            : ''),
                      },
                    ]
                  : []),
              ]}
            />
          </Disclosure>
        )}
      </Section>

      <Section id="verification" title={L('Semakan pemandu', 'Driver verification')}>
        {drivers.length === 0 && <Empty>{L('Pemandu ditambah selepas bayaran disahkan.', 'Drivers are added once payment is confirmed.')}</Empty>}
        <p className="field-hint">{L('Pemandu disemak sekali bagi setiap akaun. Buka pemandu untuk melihat dokumen dan membuat keputusan.', 'Drivers are checked once per account. Open a driver to see the documents and decide.')}</p>
        {drivers.map((driver) => {
          const lacking = missingDocuments(driver.id, documents);
          const shortLicence = !licenceCovers(driver, booking.ends_at);
          return (
            <Link
              key={driver.id}
              href={`/admin/review/${driver.id}`}
              className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 last:border-b-0 hover:bg-mist/50"
            >
              <span>
                <strong className="block">
                  {driver.full_name || L('(tiada nama)', '(no name)')} {driver.is_primary && <span className="tag ml-1">{L('Utama', 'Main')}</span>}
                </strong>
                <span className="block text-sm text-muted">
                  {L('Lesen tamat', 'Licence expires')} {driver.licence_expiry ? formatDate(`${driver.licence_expiry}T12:00:00+08:00`, locale) : '-'}
                </span>
              </span>
              <span className="flex flex-wrap gap-1">
                <StatusTag status={driver.status} labels={DRIVER_STATUS} L={L} />
                {shortLicence && <span className="tag tag-danger">{L('Lesen tamat sebelum pulang', 'Licence ends before return')}</span>}
                {lacking.map((kind) => (
                  <span key={kind} className="tag tag-warn">{L('Tiada', 'Missing')}: {L(...DOCUMENT_KIND[kind])}</span>
                ))}
              </span>
            </Link>
          );
        })}
      </Section>

      <Section id="agreement" title={L('Perjanjian', 'Agreement')}>
        {agreements.length === 0 && (
          <Empty>
            {state.allApproved
              ? L('Tiada perjanjian dijana. Pastikan templat diterbitkan di Admin > Perjanjian.', 'No agreement generated. Make sure a template is published in Admin > Agreement.')
              : L('Dijana selepas semua pemandu diluluskan.', 'Generated once every driver is approved.')}
          </Empty>
        )}
        {agreements.map((a) => (
          <div key={a.id} className="row-line text-sm">
            <span>
              {L('Versi', 'Version')} {a.version} · {a.locale === 'en' ? 'English' : 'BM'}
              <span className="block text-muted">
                {a.signed_at ? `${L('Ditandatangani', 'Signed')} ${formatDateTime(a.signed_at, locale)} · ${a.signer_name ?? ''}` : `${L('Dijana', 'Generated')} ${formatDateTime(a.created_at, locale)}`}
              </span>
            </span>
            <span>
              <StatusTag status={a.status} labels={AGREEMENT_STATUS} L={L} />
              {a.pdf_path && (
                <a href={`/api/agreements/${a.id}/pdf`} className="mt-1 block underline">
                  {L('Muat turun PDF', 'Download PDF')}
                </a>
              )}
            </span>
          </div>
        ))}
        {state.allApproved && !currentAgreement && (
          <Link href="/admin/agreement" className="btn btn-secondary btn-sm mt-3">{L('Urus templat perjanjian', 'Manage agreement templates')}</Link>
        )}
      </Section>

      <Section id="deposit" title={L('Deposit keselamatan', 'Security deposit')} aside={<StatusTag status={booking.deposit_status} labels={DEPOSIT_STATUS} L={L} />}>
        <dl>
          <Row label={L('Deposit dipersetujui', 'Agreed deposit')}>{formatRM(booking.deposit_sen)}</Row>
          <Row label={L('Dikutip', 'Collected')}>{formatRM(collected)}</Row>
          <Row label={L('Potongan', 'Deductions')}>{formatRM(deducted)}</Row>
          <Row label={L('Dipulangkan', 'Returned')}>{formatRM(returned)}</Row>
          <Row label={L('Masih dipegang', 'Still held')}>{formatRM(held)}</Row>
          {onlineHeld && (
            <>
              <Row label={L('Akan dipulangkan', 'Left to return')}>{formatRM(depositToReturn)}</Row>
              <Row label={L('Pemulangan deposit', 'Deposit return')}>
                <span data-testid="deposit-release">
                  {booking.deposit_hold ? (
                    <>
                      <span className="tag tag-warn">{L('Ditahan', 'Held back')}</span>
                      {holdReason && <span className="mt-1 block text-sm whitespace-pre-line" data-testid="deposit-hold-reason">{holdReason}</span>}
                    </>
                  ) : booking.deposit_release_at ? (
                    `${L('Dijadualkan', 'Scheduled for')} ${formatDateTime(booking.deposit_release_at, locale)}`
                  ) : booking.rental_status === 'returned' || booking.status === 'cancelled' ? (
                    L('Belum dijadualkan', 'Not scheduled')
                  ) : (
                    L('Selepas kereta dipulangkan', 'After the car is returned')
                  )}
                </span>
              </Row>
            </>
          )}
        </dl>
        {deposits.map((d) => {
          const award = d.kind === 'deduction' ? awardOf(d.id) : undefined;
          return (
            <div key={d.id} data-testid={d.kind === 'deduction' ? `deduction-${d.id}` : undefined}>
              <div className="row-line text-sm">
                <span>
                  {L(...DEPOSIT_KIND[d.kind])} · {formatDateTime(d.created_at, locale)}
                  <span className="block text-muted">{[d.method, d.reason, who(d.recorded_by)].filter(Boolean).join(' · ')}</span>
                  {award && (
                    <span className="mt-1 block font-semibold" data-testid="deduction-award">
                      {L('Diberikan kepada hos', 'Passed on to the host')}: {formatRM(award.amount_sen)}
                    </span>
                  )}
                </span>
                <span>{formatRM(d.amount_sen)}</span>
              </div>
              {community && d.kind === 'deduction' && !award && (
                <Disclosure summary={L('Berikan kepada hos', 'Pass on to the host')}>
                  <p className="field-hint mb-3">
                    {L(
                      'Untuk kerosakan atau kehilangan yang ditanggung hos. Jumlah ditambah kepada pendapatan hos dan dibayar bersama pembayaran seterusnya. Tidak melebihi potongan, sekali sahaja.',
                      'For damage or loss the host bears. The amount is added to the host’s earnings and paid with their next payout. No more than the deduction, once only.',
                    )}
                  </p>
                  <AdminForm
                    action={awardDeductionAction}
                    hidden={hidden(`award-${d.id}`, { deposit_transaction_id: d.id })}
                    compact
                    submitLabel={L('Berikan kepada hos', 'Pass on to the host')}
                    confirm={L('Tambah jumlah ini kepada pendapatan hos?', 'Add this amount to the host’s earnings?')}
                    confirmFields={['amount', 'note']}
                    fields={[
                      { name: 'amount', label: L('Jumlah (RM)', 'Amount (RM)'), required: true, inputMode: 'decimal', defaultValue: (d.amount_sen / 100).toFixed(2) },
                      { name: 'note', label: L('Nota (dipaparkan kepada hos)', 'Note (shown to the host)'), type: 'textarea', rows: 2, required: true, defaultValue: d.reason ?? '' },
                    ]}
                  />
                </Disclosure>
              )}
            </div>
          );
        })}
        {onlineHeld && (booking.rental_status === 'returned' || booking.status === 'cancelled') && (
          <div className="mt-3 space-y-3" data-testid="deposit-release-forms">
            <AdminForm
              action={releaseDepositAction}
              hidden={hidden('release')}
              fields={[]}
              submitLabel={L('Pulangkan deposit sekarang', 'Return the deposit now')}
              confirm={L(`Pulangkan ${formatRM(depositToReturn)} kepada penyewa sekarang?`, `Return ${formatRM(depositToReturn)} to the renter now?`)}
            />
            {!booking.deposit_hold && (
              <Disclosure summary={L('Tahan deposit', 'Hold the deposit')}>
                <AdminForm
                  action={holdDepositAction}
                  hidden={hidden('hold')}
                  submitLabel={L('Tahan deposit', 'Hold the deposit')}
                  secondary
                  fields={[{ name: 'reason', label: L('Sebab (admin sahaja)', 'Reason (admin only)'), type: 'textarea', rows: 2, required: true }]}
                />
              </Disclosure>
            )}
          </div>
        )}
        {booking.status === 'confirmed' && (
          <Disclosure summary={L('Rekod transaksi deposit', 'Record a deposit entry')}>
            <AdminForm
              action={depositAction}
              hidden={hidden('deposit', { idempotency_key: crypto.randomUUID() })}
              submitLabel={L('Semak dan rekod', 'Review and record')}
              confirm={L('Rekod transaksi deposit ini?', 'Record this deposit entry?')}
              confirmFields={['kind', 'amount', 'reason']}
              fields={[
                {
                  name: 'kind',
                  label: L('Jenis', 'Type'),
                  type: 'select',
                  required: true,
                  defaultValue: collectInPerson ? 'collected' : booking.deposit_online ? 'deduction' : 'returned',
                  // A deposit paid online was collected by the payment and goes back by refund: only a deduction is recorded here.
                  options: booking.deposit_online
                    ? [{ value: 'deduction', label: L('Potongan (perlu sebab)', 'Deduction (reason required)') }]
                    : [
                        { value: 'collected', label: L('Dikutip daripada penyewa', 'Collected from renter') },
                        { value: 'deduction', label: L('Potongan (perlu sebab)', 'Deduction (reason required)') },
                        { value: 'returned', label: L('Dipulangkan kepada penyewa', 'Returned to renter') },
                      ],
                },
                {
                  name: 'amount',
                  label: L('Jumlah (RM)', 'Amount (RM)'),
                  required: true,
                  inputMode: 'decimal',
                  // A deduction's amount is the admin's to decide; a return in person is usually all that is held.
                  defaultValue: collectInPerson ? (booking.deposit_sen / 100).toFixed(2) : !booking.deposit_online && held > 0 ? (held / 100).toFixed(2) : '',
                },
                {
                  name: 'method',
                  label: L('Kaedah', 'Method'),
                  type: 'select',
                  options: [
                    { value: 'cash', label: L('Tunai', 'Cash') },
                    { value: 'transfer', label: L('Pindahan bank', 'Bank transfer') },
                    { value: 'ewallet', label: 'E-wallet / DuitNow QR' },
                  ],
                },
                { name: 'reason', label: L('Sebab / nota', 'Reason / note'), type: 'textarea', rows: 2 },
              ]}
            />
          </Disclosure>
        )}
      </Section>

      <Section id="handover" title={L('Ambil dan pulang', 'Pickup and return')}>
        {booking.rental_status === 'not_started' && missing.length > 0 && (
          <div className="notice notice-warn text-sm">
            <strong>{L('Belum sedia untuk diambil:', 'Not ready for pickup yet:')}</strong>
            <ul className="mt-1 list-disc pl-5">
              {missing.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {booking.rental_status === 'not_started' && missing.length === 0 && booking.deposit_status === 'due' && (
          <p className="notice notice-warn text-sm font-semibold">
            {L('Kutip deposit', 'Collect the deposit of')} {formatRM(booking.deposit_sen)} {L('semasa serahan dan rekodkan di bahagian Deposit.', 'at handover and record it in the Deposit section.')}
          </p>
        )}

        <HandoverPanel
          bookingId={booking.id}
          bookingConfirmed={booking.status === 'confirmed'}
          rentalStatus={booking.rental_status}
          canStartPickup={missing.length === 0}
          handovers={handovers}
          photos={handoverPhotos}
          refusal={booking.handover_refused_at ? { at: booking.handover_refused_at, note: handoverNotes.refused } : null}
          problemNote={handoverNotes.problem}
          actions={{ save: saveHandoverAction, confirm: confirmHandoverAction }}
          recordedBy={who}
          L={L}
          locale={locale}
        />
      </Section>

      <Section id="requests" title={L('Permintaan pelanggan', 'Customer requests')}>
        {requests.length === 0 && <Empty>{L('Tiada permintaan.', 'No requests.')}</Empty>}
        {requests.map((r) => (
          <div key={r.id} className="mt-3 rounded-xl border border-line-soft p-3 first:mt-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>{L(...REQUEST_KIND[r.kind])}</strong>
              <StatusTag status={r.status} labels={REQUEST_STATUS} L={L} />
            </div>
            <p className="text-sm text-muted">{formatDateTime(r.created_at, locale)}</p>
            {r.kind === 'date_change' && r.requested_starts_at && r.requested_ends_at && (
              <p className="mt-1 text-sm font-semibold">
                {formatDateTime(r.requested_starts_at, locale)} – {formatDateTime(r.requested_ends_at, locale)}
              </p>
            )}
            {r.message && <p className="mt-1 text-sm whitespace-pre-line">{r.message}</p>}
            {r.admin_response && <p className="notice mt-2 text-sm">{L('Jawapan', 'Reply')}: {r.admin_response}</p>}
            {r.status === 'pending' && (
              <div className="mt-3">
                <p className="field-hint mb-2">
                  {r.kind === 'cancellation'
                    ? L('Meluluskan akan membatalkan tempahan, melepaskan tarikh dan membuat bayaran balik mengikut pilihan di bawah.', 'Approving cancels the booking, releases the dates and makes the refunds for the choice below.')
                    : L('Meluluskan akan menyemak konflik dahulu, kemudian memindahkan tempahan ke tarikh yang diminta.', 'Approving checks for conflicts first, then moves the booking to the requested dates.')}
                </p>
                <AdminForm
                  action={decideRequestAction}
                  hidden={hidden(`request-${r.id}`, { request_id: r.id })}
                  compact
                  submitLabel={L('Hantar keputusan', 'Send decision')}
                  confirm={L('Hantar keputusan ini kepada penyewa?', 'Send this decision to the renter?')}
                  confirmFields={r.kind === 'cancellation' ? ['decision', 'choice', 'response'] : ['decision', 'response']}
                  fields={[
                    {
                      name: 'decision',
                      label: L('Keputusan', 'Decision'),
                      type: 'select',
                      required: true,
                      options: [
                        { value: 'approved', label: L('Luluskan', 'Approve') },
                        { value: 'declined', label: L('Tolak', 'Decline') },
                      ],
                    },
                    // Approving a cancellation needs the same choice as cancelling: the car's rule, or a full refund.
                    ...(r.kind === 'cancellation'
                      ? [{ name: 'choice', label: L('Jika diluluskan: cara membatalkan', 'If approved: how to cancel'), type: 'select' as const, options: cancelChoices }]
                      : []),
                    { name: 'response', label: L('Mesej kepada penyewa', 'Message to the renter'), type: 'textarea', rows: 2 },
                  ]}
                />
              </div>
            )}
          </div>
        ))}
      </Section>

      <Section id="activity" title={L('Sejarah aktiviti', 'Activity history')}>
        {bundle.audit.length === 0 && <Empty>{L('Tiada aktiviti direkodkan.', 'No activity recorded.')}</Empty>}
        <ol>
          {bundle.audit.map((entry) => (
            <li key={entry.id} className="row-line text-sm">
              <span>
                <code className="text-xs">{entry.action}</code>
                <span className="block text-muted">{entry.actor_role === 'system' ? L('sistem', 'system') : `${entry.actor_role} · ${who(entry.actor_id)}`}</span>
              </span>
              <span className="font-normal text-muted">{formatDateTime(entry.created_at, locale)}</span>
            </li>
          ))}
        </ol>
      </Section>
    </div>
  );
}

/**
 * One way of settling a booking whose car was not taken: what goes back to the renter and what the host earns (as
 * cancelBooking would work it out now), then a button with a confirm step. The amounts are sent back with the form so a
 * change in the meantime is caught.
 */
function UnattendedChoiceForm({
  testId,
  heading,
  intro,
  preview,
  action,
  bookingId,
  submitLabel,
  confirmText,
  L,
}: {
  testId: string;
  heading: string;
  intro: string;
  preview: CancellationPreview | { ok: false } | null;
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  bookingId: string;
  submitLabel: string;
  confirmText: string;
  L: (ms: string, en: string) => string;
}) {
  if (!preview?.ok) return <p className="text-sm text-muted">{L('Tidak boleh dibatalkan sekarang.', 'Cannot be cancelled right now.')}</p>;
  const { refunds, outcome } = preview;
  return (
    <div data-testid={testId}>
      {heading && <h3 className="font-bold">{heading}</h3>}
      <p className="text-sm">{intro}</p>
      <dl className="my-2">
        <Row label={L('Dipulangkan kepada penyewa', 'Refunded to the renter')}>
          <span data-testid={`${testId}-refund`}>{formatRM(refunds.totalSen)}</span>
          <span className="block text-sm text-muted">
            {L('sewa', 'rental')} {formatRM(refunds.rentalSen)}, {L('caj perkhidmatan', 'service fee')} {formatRM(refunds.serviceFeeSen)}, {L('deposit', 'deposit')} {formatRM(refunds.depositSen)}
          </span>
        </Row>
        <Row label={L('Pendapatan hos', 'Host earns')}>
          <span data-testid={`${testId}-earning`}>{formatRM(outcome.hostEarningSen)}</span>
        </Row>
      </dl>
      <AdminForm
        action={action}
        hidden={{ booking_id: bookingId, shown_refund: String(refunds.totalSen), shown_earning: String(outcome.hostEarningSen), form_id: `${testId}-` }}
        fields={[]}
        compact
        danger
        submitLabel={submitLabel}
        confirm={`${confirmText} ${L('Penyewa dipulangkan', 'The renter is refunded')} ${formatRM(refunds.totalSen)}; ${L('hos mendapat', 'the host earns')} ${formatRM(outcome.hostEarningSen)}.`}
      />
    </div>
  );
}
