import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { HandoverPanel } from '@/components/HandoverPanel';
import { Row, Section, StatusTag } from '@/components/admin/ui';
import { BOOKING_STATUS, PAYMENT_STATUS, RENTAL_STATUS } from '@/lib/admin/labels';
import { PICKUP_BLOCKER_MESSAGE, expiredPapers } from '@/lib/handover-rules';
import { requireHost } from '@/lib/host/auth';
import { getHostBooking } from '@/lib/host/data';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { UUID } from '@/lib/renter/data';
import { createUserClient } from '@/lib/supabase/server';
import { formatDateTime, klDateKey } from '@/lib/time';
import type { Handover, Vehicle } from '@/lib/types';
import { confirmHostHandoverAction, refuseHostHandoverAction, saveHostHandoverAction } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Tempahan', 'Booking') };
}

/**
 * One booking on the host's own car. Everything is read as the host: the booking and its drivers through the
 * host_bookings and host_booking_drivers views, the car, handovers and photos through row level security.
 * The renter's email, identity number, full licence number, address, date of birth and documents are never here.
 */
export default async function HostBookingPage({ params }: PageProps<'/host/bookings/[id]'>) {
  const { id } = await params;
  await requireHost(`/host/bookings/${id}`);
  if (!UUID.test(id)) notFound();
  const locale = await getLocale();
  const L = pick(locale);

  const found = await getHostBooking(id);
  if (!found) notFound();
  const { booking, drivers } = found;
  const supabase = await createUserClient();
  const [{ data: vehicleRow }, { data: handoverRows }, { data: photoRows }, models] = await Promise.all([
    supabase.from('vehicles').select('*').eq('id', booking.vehicle_id).maybeSingle(),
    supabase.from('handovers').select('*').eq('booking_id', id),
    supabase.from('handover_photos').select('id, handover_id').eq('booking_id', id).order('created_at'),
    getCarModels(),
  ]);
  const vehicle = vehicleRow as Vehicle | null;
  const handovers = (handoverRows ?? []) as Handover[];
  const modelName = models.find((m) => m.id === vehicle?.model_id)?.name ?? '';
  const papers = vehicle ? expiredPapers(vehicle, klDateKey(new Date())) : [];
  const confirmed = booking.status === 'confirmed';
  const beforePickup = confirmed && booking.rental_status === 'not_started';

  return (
    <>
      <p>
        <Link href="/host/bookings" className="btn-plain text-sm underline">← {L('Tempahan', 'Bookings')}</Link>
      </p>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="h-display text-3xl" data-testid="host-booking-reference">{booking.reference}</h1>
        {booking.ready_for_pickup && booking.rental_status === 'not_started' && <span className="tag tag-live">{L('Sedia untuk diambil', 'Ready for pickup')}</span>}
      </div>

      <Section id="booking" title={L('Tempahan', 'Booking')}>
        <dl>
          <Row label={L('Kereta', 'Car')}>{modelName}{vehicle?.registration_no ? ` · ${vehicle.registration_no}` : ''}</Row>
          <Row label={L('Ambil', 'Pickup')}>{formatDateTime(booking.starts_at, locale)}</Row>
          <Row label={L('Pulang', 'Return')}>{formatDateTime(booking.ends_at, locale)}</Row>
          <Row label={L('Tempoh', 'Duration')}>{booking.days} {L('hari', 'day(s)')}</Row>
          <Row label={L('Tempahan', 'Booking')}><StatusTag status={booking.status} labels={BOOKING_STATUS} L={L} /></Row>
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
          refusal={booking.handover_refused_at ? { at: booking.handover_refused_at, note: booking.handover_refused_note } : null}
          actions={{ save: saveHostHandoverAction, confirm: confirmHostHandoverAction, refuse: refuseHostHandoverAction }}
          L={L}
          locale={locale}
        />
      </Section>
    </>
  );
}
