import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { HandoverPanel } from '@/components/HandoverPanel';
import { RequestPanel } from '@/components/RequestPanel';
import { TripPlaces } from '@/components/TripPlaces';
import { AdminForm } from '@/components/admin/AdminForm';
import { Row, Section, StatusTag } from '@/components/admin/ui';
import { BOOKING_STATUS, PAYMENT_STATUS, RENTAL_STATUS } from '@/lib/admin/labels';
import { bookingStatusKey } from '@/lib/booking-state';
import { previewCancellation } from '@/lib/cancellation';
import { countryName } from '@/lib/countries';
import { canMarkNoShow, noShowFrom } from '@/lib/deadlines';
import { DATE_CHANGE_MESSAGE, DATE_CHANGE_REASON_MAX, DATE_CHANGE_REASON_MIN, dateChangeRefusal } from '@/lib/date-change-rules';
import { readHandoverNotes } from '@/lib/handover-notes';
import { PICKUP_BLOCKER_MESSAGE, expiredPapers } from '@/lib/handover-rules';
import { requireHost } from '@/lib/host/auth';
import { getHostBooking, getPendingDateChange } from '@/lib/host/data';
import { getCarModels } from '@/lib/host/listings';
import { HOST_CANCEL_REASON_MAX, HOST_CANCEL_REASON_MIN } from '@/lib/host/rules';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { UUID } from '@/lib/renter/data';
import { getSettings } from '@/lib/settings';
import { createUserClient } from '@/lib/supabase/server';
import { formatDateTime, klDateKey } from '@/lib/time';
import type { Handover, Vehicle } from '@/lib/types';
import { answerHostRequestAction, cancelAsHostAction, confirmHostHandoverAction, decideDateChangeAction, markNoShowAction, refuseHostHandoverAction, saveHostHandoverAction } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Tempahan', 'Booking') };
}

/**
 * One booking on the host's own car. Everything is read as the host: the booking and its drivers through the
 * host_bookings and host_booking_drivers views, the car, handovers and photos through row level security.
 * The renter's email, identity number, full licence number, address, date of birth and documents are never here.
 */
export default async function HostBookingPage({ params, searchParams }: PageProps<'/host/bookings/[id]'>) {
  const { id } = await params;
  const { cancelled: justCancelled } = await searchParams;
  await requireHost(`/host/bookings/${id}`);
  if (!UUID.test(id)) notFound();
  const locale = await getLocale();
  const L = pick(locale);

  const found = await getHostBooking(id);
  if (!found) notFound();
  const { booking, drivers } = found;
  const supabase = await createUserClient();
  const [{ data: vehicleRow }, { data: handoverRows }, { data: photoRows }, models, handoverNotes] = await Promise.all([
    supabase.from('vehicles').select('*').eq('id', booking.vehicle_id).maybeSingle(),
    supabase.from('handovers').select('*').eq('booking_id', id),
    supabase.from('handover_photos').select('id, handover_id').eq('booking_id', id).order('created_at'),
    getCarModels(),
    // Read as the host: row level security gives the host the notes on their own bookings, and the renter none.
    readHandoverNotes(id, supabase).catch(() => ({ refused: null, problem: null })),
  ]);
  const vehicle = vehicleRow as Vehicle | null;
  const handovers = (handoverRows ?? []) as Handover[];
  const modelName = models.find((m) => m.id === vehicle?.model_id)?.name ?? '';
  const papers = vehicle ? expiredPapers(vehicle, klDateKey(new Date())) : [];
  const confirmed = booking.status === 'confirmed';
  const beforePickup = confirmed && booking.rental_status === 'not_started';
  // What cancelling now would cost: the renter is refunded in full and the host pays the penalty (nothing for the business).
  const cancelPreview = beforePickup ? await previewCancellation(booking.id, 'host') : null;
  // A renter who has not come: markable once the wait after the pickup time has passed, unless this host refused the handover.
  const waitMinutes = beforePickup ? (await getSettings()).no_show_wait_minutes : 0;
  const noShowOpen = beforePickup && !booking.handover_refused_at && canMarkNoShow(booking, new Date(), waitMinutes);
  const noShowPreview = noShowOpen ? await previewCancellation(booking.id, 'no_show') : null;
  // A renter's request to move to other dates of the same length. The rules are shown now and checked again when the host decides.
  const dateChange = beforePickup ? await getPendingDateChange(booking.id) : null;
  const dateChangeBlocker =
    dateChange?.requested_starts_at && dateChange.requested_ends_at && vehicle
      ? dateChangeRefusal({
          booking,
          vehicle,
          start: new Date(dateChange.requested_starts_at),
          end: new Date(dateChange.requested_ends_at),
          now: new Date(),
          leadTimeHours: (await getSettings()).lead_time_hours,
        })
      : null;

  return (
    <>
      <p>
        <Link href="/host/bookings" className="btn-plain text-sm underline">← {L('Tempahan', 'Bookings')}</Link>
      </p>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="h-display text-3xl" data-testid="host-booking-reference">{booking.reference}</h1>
        {booking.ready_for_pickup && booking.rental_status === 'not_started' && <span className="tag tag-live">{L('Sedia untuk diambil', 'Ready for pickup')}</span>}
      </div>

      {justCancelled === 'no_show' && booking.status === 'cancelled' && (
        <p role="status" className="notice font-semibold" data-testid="host-no-show-notice">
          {L('Tempahan ini ditutup kerana penyewa tidak hadir.', 'This booking was closed because the renter did not show up.')}
        </p>
      )}
      {justCancelled === '1' && booking.status === 'cancelled' && (
        <p role="status" className="notice font-semibold" data-testid="host-cancelled-notice">
          {L('Tempahan ini telah dibatalkan. Penyewa akan dipulangkan sepenuhnya.', 'This booking has been cancelled. The renter is refunded in full.')}
        </p>
      )}

      {booking.approval_status !== 'not_required' && (
        <Section id="request" title={L('Permintaan tempahan', 'Booking request')}>
          <RequestPanel booking={booking} action={answerHostRequestAction} L={L} locale={locale} testId="host-request" />
        </Section>
      )}

      {dateChange?.requested_starts_at && dateChange.requested_ends_at && (
        <Section id="date-change" title={L('Permintaan tukar tarikh', 'Date change request')}>
          <HostDateChange
            bookingId={booking.id}
            request={{ id: dateChange.id, message: dateChange.message, startsAt: dateChange.requested_starts_at, endsAt: dateChange.requested_ends_at }}
            current={{ startsAt: booking.starts_at, endsAt: booking.ends_at, days: booking.days }}
            blocker={dateChangeBlocker}
            L={L}
            locale={locale}
          />
        </Section>
      )}

      <Section id="booking" title={L('Tempahan', 'Booking')}>
        <dl>
          <Row label={L('Kereta', 'Car')}>{modelName}{vehicle?.registration_no ? ` · ${vehicle.registration_no}` : ''}</Row>
          <Row label={L('Ambil', 'Pickup')}>{formatDateTime(booking.starts_at, locale)}</Row>
          <Row label={L('Pulang', 'Return')}>{formatDateTime(booking.ends_at, locale)}</Row>
          <Row label={L('Tempoh', 'Duration')}>{booking.days} {L('hari', 'day(s)')}</Row>
          <Row label={L('Tempahan', 'Booking')}><StatusTag status={bookingStatusKey(booking)} labels={BOOKING_STATUS} L={L} /></Row>
          <Row label={L('Bayaran sewa', 'Rental payment')}><StatusTag status={booking.payment_status} labels={PAYMENT_STATUS} L={L} /></Row>
          <Row label={L('Sewaan', 'Rental')}><StatusTag status={booking.rental_status} labels={RENTAL_STATUS} L={L} /></Row>
          <Row label={L('Jumlah sewa', 'Rental total')}>{formatRM(booking.rental_total_sen)}</Row>
          <Row label={L('Komisen platform', 'Platform commission')}>{formatRM(booking.commission_sen)}</Row>
          <Row label={L('Pendapatan anda', 'Your earnings')}>
            <span data-testid="host-booking-earnings">{formatRM(booking.host_earnings_sen)}</span>
          </Row>
          <Row label={L('Deposit keselamatan', 'Security deposit')}>{formatRM(booking.deposit_sen)}</Row>
        </dl>
      </Section>

      <Section id="places" title={L('Tempat ambil dan pulang', 'Pickup and return places')}>
        <TripPlaces trip={booking} L={L} locale={locale} />
      </Section>

      <Section id="renter" title={L('Penyewa', 'Renter')}>
        <dl>
          <Row label={L('Nama', 'Name')}>{booking.customer_name}</Row>
          <Row label={L('Telefon', 'Phone')}>
            {booking.customer_phone ? (
              <a className="underline" href={`tel:${booking.customer_phone.replace(/[^+\d]/g, '')}`}>{booking.customer_phone}</a>
            ) : (
              <span className="text-muted">{L('Dipaparkan selepas tempahan disahkan.', 'Shown once the booking is confirmed.')}</span>
            )}
          </Row>
        </dl>
        <h3 className="mt-4 font-bold">{L('Pemandu', 'Drivers')}</h3>
        {drivers.length === 0 ? (
          <p className="py-2 text-sm text-muted">{L('Pemandu ditambah selepas bayaran disahkan.', 'Drivers are added once payment is confirmed.')}</p>
        ) : (
          <ul>
            {drivers.map((driver, index) => (
              <li key={index} className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 text-sm last:border-b-0" data-testid="host-driver">
                <span>
                  <strong className="block">{driver.full_name || '-'}</strong>
                  <span className="block text-muted">
                    {driver.is_primary ? L('Pemandu utama', 'Main driver') : L('Pemandu tambahan', 'Additional driver')} · {L('Lesen', 'Licence')} •••• {driver.licence_last4 || '-'}
                    {driver.licence_country && <span data-testid="host-driver-licence-country"> · {L('dikeluarkan di', 'issued in')} {countryName(driver.licence_country, locale)}</span>}
                  </span>
                </span>
                {driver.verified ? <span className="tag tag-live">{L('Disahkan', 'Verified')}</span> : <span className="tag tag-warn">{L('Belum disahkan', 'Not verified yet')}</span>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="handover" title={L('Ambil dan pulang', 'Pickup and return')}>
        {beforePickup && !booking.ready_for_pickup && (
          <p className="notice notice-warn text-sm">
            {L(
              'Belum sedia untuk diambil: bayaran, semakan semua pemandu dan perjanjian yang ditandatangani masih ditunggu. Kami akan semak; anda boleh merekod pengambilan setelah sedia.',
              'Not ready for pickup yet: payment, every driver’s check and the signed agreement are still awaited. We check these; you can record the pickup once it is ready.',
            )}
          </p>
        )}
        {beforePickup && papers.length > 0 && (
          <ul className="notice notice-danger list-disc pl-8 text-sm" role="alert">
            {papers.map((paper) => (
              <li key={paper}>{L(...PICKUP_BLOCKER_MESSAGE[paper])}</li>
            ))}
          </ul>
        )}
        <HandoverPanel
          bookingId={booking.id}
          bookingConfirmed={confirmed}
          rentalStatus={booking.rental_status}
          canStartPickup={booking.ready_for_pickup && papers.length === 0}
          handovers={handovers}
          photos={photoRows ?? []}
          refusal={booking.handover_refused_at ? { at: booking.handover_refused_at, note: handoverNotes.refused } : null}
          problemNote={handoverNotes.problem}
          actions={{ save: saveHostHandoverAction, confirm: confirmHostHandoverAction, refuse: refuseHostHandoverAction }}
          L={L}
          locale={locale}
        />
      </Section>

      {beforePickup && (
        <Section id="no-show" title={L('Penyewa tidak hadir', 'Renter did not show up')}>
          {booking.handover_refused_at ? (
            <p className="py-2 text-sm text-muted" data-testid="host-no-show-waits">
              {L(
                'Anda telah merekodkan bahawa kereta tidak dapat diserahkan. Admin akan memutuskan langkah seterusnya.',
                'You recorded that the car could not be handed over. The admin will decide what happens next.',
              )}
            </p>
          ) : noShowPreview?.ok ? (
            <HostNoShow bookingId={booking.id} refundSen={noShowPreview.refunds.totalSen} earningSen={noShowPreview.outcome.hostEarningSen} refundPct={noShowPreview.outcome.refundPct} L={L} />
          ) : (
            <p className="py-2 text-sm text-muted" data-testid="host-no-show-wait">
              {L(
                `Anda boleh menanda penyewa tidak hadir selepas ${formatDateTime(noShowFrom(new Date(booking.starts_at), waitMinutes), 'ms')}.`,
                `You can mark the renter as not having shown up after ${formatDateTime(noShowFrom(new Date(booking.starts_at), waitMinutes), 'en')}.`,
              )}
            </p>
          )}
        </Section>
      )}

      {beforePickup && (
        <Section id="cancel" title={L('Batalkan tempahan', 'Cancel booking')}>
          {cancelPreview?.ok ? (
            <HostCancel
              bookingId={booking.id}
              refundSen={cancelPreview.refunds.totalSen}
              penaltySen={cancelPreview.outcome.hostPenaltySen}
              L={L}
            />
          ) : (
            <p className="py-2 text-sm text-muted">{L('Tempahan ini tidak dapat dibatalkan sekarang.', 'This booking cannot be cancelled right now.')}</p>
          )}
        </Section>
      )}
    </>
  );
}

/**
 * Cancelling as the host: what it costs is shown first (the renter is refunded in full, the host earns nothing and
 * pays the penalty), then a reason is asked for and a confirm dialog repeats the amounts. The amounts are sent back
 * with the form so a change in the meantime is caught.
 */
function HostCancel({ bookingId, refundSen, penaltySen, L }: { bookingId: string; refundSen: number; penaltySen: number; L: (ms: string, en: string) => string }) {
  const penalty = penaltySen > 0 ? formatRM(penaltySen) : null;
  const confirm = penalty
    ? L(
        `Batalkan tempahan ini? Penyewa dipulangkan ${formatRM(refundSen)} sepenuhnya, anda tidak mendapat pendapatan daripadanya dan penalti ${penalty} ditolak daripada baki anda.`,
        `Cancel this booking? The renter is refunded ${formatRM(refundSen)} in full, you earn nothing from it and a penalty of ${penalty} is taken from your balance.`,
      )
    : L(
        `Batalkan tempahan ini? Penyewa dipulangkan ${formatRM(refundSen)} sepenuhnya dan anda tidak mendapat pendapatan daripadanya.`,
        `Cancel this booking? The renter is refunded ${formatRM(refundSen)} in full and you earn nothing from it.`,
      );
  return (
    <>
      <dl data-testid="host-cancel-cost">
        <Row label={L('Dipulangkan kepada penyewa', 'Refunded to the renter')}>
          <span data-testid="host-cancel-refund">{formatRM(refundSen)}</span>
          <span className="block text-sm text-muted">{L('Sepenuhnya: sewa, caj perkhidmatan dan deposit.', 'In full: the rental, the service fee and the deposit.')}</span>
        </Row>
        <Row label={L('Pendapatan anda daripada tempahan ini', 'Your earnings from this booking')}>{formatRM(0)}</Row>
        <Row label={L('Penalti ditolak daripada baki anda', 'Penalty taken from your balance')}>
          <span data-testid="host-cancel-penalty">{formatRM(penaltySen)}</span>
        </Row>
      </dl>
      <p className="my-3 text-sm text-muted">
        {L(
          'Pembatalan berulang dalam tempoh singkat ditandakan kepada admin. Sebab anda dilihat oleh admin dan dihantar kepada penyewa dalam emel.',
          'Repeated cancellations within a short time are flagged to the admin. The admin sees your reason and the renter gets it in their email.',
        )}
      </p>
      <AdminForm
        action={cancelAsHostAction}
        hidden={{ booking_id: bookingId, shown_penalty: String(penaltySen), shown_refund: String(refundSen), form_id: 'host-cancel-' }}
        compact
        danger
        submitLabel={L('Batalkan tempahan', 'Cancel booking')}
        confirm={confirm}
        fields={[
          {
            name: 'reason',
            label: L('Sebab pembatalan', 'Reason for cancelling'),
            type: 'textarea',
            required: true,
            rows: 3,
            hint: L(
              `Sekurang-kurangnya ${HOST_CANCEL_REASON_MIN} dan paling banyak ${HOST_CANCEL_REASON_MAX} aksara.`,
              `At least ${HOST_CANCEL_REASON_MIN} and at most ${HOST_CANCEL_REASON_MAX} characters.`,
            ),
          },
        ]}
      />
    </>
  );
}

/**
 * Marking a no-show as the host: what it gives each side is shown first (under the last tier of the car's cancellation
 * rule), a confirm dialog repeats it, and the amounts are sent back with the form so a change in the meantime is caught.
 */
function HostNoShow({ bookingId, refundSen, earningSen, refundPct, L }: { bookingId: string; refundSen: number; earningSen: number; refundPct: number; L: (ms: string, en: string) => string }) {
  const confirm = L(
    `Tandakan penyewa tidak hadir dan tutup tempahan ini? Penyewa dipulangkan ${formatRM(refundSen)} dan anda mendapat ${formatRM(earningSen)}.`,
    `Mark the renter as not having shown up and close this booking? The renter is refunded ${formatRM(refundSen)} and you earn ${formatRM(earningSen)}.`,
  );
  return (
    <>
      <dl data-testid="host-no-show-cost">
        <Row label={L('Dipulangkan kepada penyewa', 'Refunded to the renter')}>
          <span data-testid="host-no-show-refund">{formatRM(refundSen)}</span>
          <span className="block text-sm text-muted">
            {L(
              `Sewa dipulangkan ${refundPct}% mengikut peraturan pembatalan kereta ini selepas masa ambil. Deposit dipulangkan sepenuhnya.`,
              `The rental is refunded at ${refundPct}% under this car’s cancellation rule for after pickup time. The deposit is returned in full.`,
            )}
          </span>
        </Row>
        <Row label={L('Pendapatan anda daripada tempahan ini', 'Your earnings from this booking')}>
          <span data-testid="host-no-show-earning">{formatRM(earningSen)}</span>
        </Row>
      </dl>
      <div className="mt-3">
        <AdminForm
          action={markNoShowAction}
          hidden={{ booking_id: bookingId, shown_refund: String(refundSen), shown_earning: String(earningSen), form_id: 'host-no-show-' }}
          fields={[]}
          compact
          danger
          submitLabel={L('Tandakan tidak hadir', 'Mark as no-show')}
          confirm={confirm}
        />
      </div>
    </>
  );
}

/**
 * A renter's request to move the booking to other dates of the same number of days. The old and the new period are shown
 * in Kuala Lumpur time, with what stays the same (the price, so your earnings). Approving asks to confirm; declining
 * asks for a reason first (the page says how long it may be) and the renter reads it in the outcome email. A request that
 * can no longer be approved says why and keeps only the decline.
 */
function HostDateChange({
  bookingId,
  request,
  current,
  blocker,
  L,
  locale,
}: {
  bookingId: string;
  request: { id: string; message: string; startsAt: string; endsAt: string };
  current: { startsAt: string; endsAt: string; days: number };
  blocker: ReturnType<typeof dateChangeRefusal>;
  L: (ms: string, en: string) => string;
  locale: 'ms' | 'en';
}) {
  const hidden = (decision: string) => ({ booking_id: bookingId, request_id: request.id, decision, form_id: `host-date-change-${decision}-` });
  return (
    <div data-testid="host-date-change">
      <p className="mb-3 text-sm text-muted">
        {L(
          'Penyewa meminta tarikh lain dengan bilangan hari yang sama. Harga tidak berubah, jadi pendapatan anda sama. Tarikh asal kekal sehingga anda meluluskan.',
          'The renter asks for other dates with the same number of days. The price does not change, so your earnings stay the same. The original dates stay until you approve.',
        )}
      </p>
      <dl>
        <Row label={L('Tarikh sekarang', 'Current dates')}>
          <span data-testid="host-date-change-current">{formatDateTime(current.startsAt, locale)} – {formatDateTime(current.endsAt, locale)}</span>
          <span className="block text-sm text-muted">{current.days} {L('hari', 'day(s)')}</span>
        </Row>
        <Row label={L('Tarikh diminta', 'Requested dates')}>
          <span data-testid="host-date-change-requested">{formatDateTime(request.startsAt, locale)} – {formatDateTime(request.endsAt, locale)}</span>
        </Row>
        {request.message && (
          <Row label={L('Mesej penyewa', 'Renter’s message')}>
            <span className="whitespace-pre-line">{request.message}</span>
          </Row>
        )}
      </dl>
      {blocker && (
        <p role="alert" className="notice notice-warn my-3 text-sm" data-testid="host-date-change-blocker">
          {L(...DATE_CHANGE_MESSAGE[blocker])}
        </p>
      )}
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <div>
          <AdminForm
            action={decideDateChangeAction}
            hidden={hidden('approved')}
            fields={[]}
            compact
            disabled={blocker !== null}
            submitLabel={L('Luluskan tukar tarikh', 'Approve the change')}
            confirm={L(
              `Pindahkan tempahan ini ke ${formatDateTime(request.startsAt, 'ms')} – ${formatDateTime(request.endsAt, 'ms')}? Penyewa akan dimaklumkan dan perlu menandatangani perjanjian baharu.`,
              `Move this booking to ${formatDateTime(request.startsAt, 'en')} – ${formatDateTime(request.endsAt, 'en')}? The renter is told and must sign a new agreement.`,
            )}
          />
        </div>
        <div>
          <AdminForm
            action={decideDateChangeAction}
            hidden={hidden('declined')}
            compact
            danger
            submitLabel={L('Tolak tukar tarikh', 'Decline the change')}
            confirm={L('Tolak permintaan ini? Penyewa membaca sebab anda dalam emel.', 'Decline this request? The renter reads your reason in an email.')}
            fields={[
              {
                name: 'reason',
                label: L('Sebab menolak', 'Reason for declining'),
                type: 'textarea',
                required: true,
                rows: 3,
                hint: L(
                  `Sekurang-kurangnya ${DATE_CHANGE_REASON_MIN} dan paling banyak ${DATE_CHANGE_REASON_MAX} aksara. Penyewa membacanya dalam emel keputusan.`,
                  `At least ${DATE_CHANGE_REASON_MIN} and at most ${DATE_CHANGE_REASON_MAX} characters. The renter reads it in the outcome email.`,
                ),
              },
            ]}
          />
        </div>
      </div>
    </div>
  );
}
