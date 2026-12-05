import type { Metadata } from 'next';
import Link from 'next/link';
import { StatusTag } from '@/components/admin/ui';
import { BOOKING_STATUS, RENTAL_STATUS } from '@/lib/admin/labels';
import { bookingStatusKey, requestState, timeLeft } from '@/lib/booking-state';
import { requireHost } from '@/lib/host/auth';
import { listHostBookings, listHostVehicles } from '@/lib/host/data';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatDateTime } from '@/lib/time';
import type { PlaceKind } from '@/lib/trip-rules';
import type { HostBooking } from '@/lib/types';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Tempahan', 'Bookings') };
}

/**
 * Bookings on the host's own cars, from the host_bookings view: requests waiting for the host's answer first (the one
 * due soonest on top, with the time left), then what is coming up or on rental, then the rest.
 */
export default async function HostBookingsPage() {
  await requireHost('/host/bookings');
  const locale = await getLocale();
  const L = pick(locale);
  const [bookings, cars, models] = await Promise.all([listHostBookings(), listHostVehicles(), getCarModels()]);
  const carName = (vehicleId: string) => {
    const car = cars.find((c) => c.id === vehicleId);
    if (!car) return '';
    const model = models.find((m) => m.id === car.model_id)?.name ?? '';
    return car.registration_no ? `${model} · ${car.registration_no}` : model;
  };
  const now = new Date();
  const waiting = bookings
    .filter((b) => requestState(b, now) === 'waiting')
    .sort((a, b) => new Date(a.host_respond_by ?? 0).getTime() - new Date(b.host_respond_by ?? 0).getTime());
  const current = bookings.filter((b) => b.status === 'confirmed' && b.rental_status !== 'returned');
  const others = bookings.filter((b) => !current.includes(b) && !waiting.includes(b)).reverse();
  const answerWithin = (b: HostBooking) => {
    const left = timeLeft(b.host_respond_by ?? now, now);
    return L(`Jawab dalam ${left.hours} jam ${left.minutes} minit`, `Answer within ${left.hours} h ${left.minutes} min`);
  };

  // A short marker for a leg away from the host's location: which terminal, or the renter's address.
  const short = (place: PlaceKind) => (place === 'klia_t1' ? 'KLIA T1' : place === 'klia_t2' ? 'KLIA T2' : L('Alamat', 'Address'));
  const placeMarkers = (b: HostBooking) =>
    [
      b.pickup_place && b.pickup_place !== 'host' ? `${L('Ambil', 'Pickup')}: ${short(b.pickup_place)}` : '',
      b.return_place && b.return_place !== 'host' ? `${L('Pulang', 'Return')}: ${short(b.return_place)}` : '',
    ].filter(Boolean);

  const row = (b: HostBooking) => (
    <Link key={b.id} href={`/host/bookings/${b.id}`} className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 last:border-b-0 hover:bg-mist/50" data-testid="host-booking">
      <span>
        <strong className="block">{b.reference} · {carName(b.vehicle_id)}</strong>
        <span className="block text-sm text-muted">{formatDateTime(b.starts_at, locale)} → {formatDateTime(b.ends_at, locale)}</span>
      </span>
      <span className="flex flex-wrap gap-1">
        {b.status === 'confirmed' ? <StatusTag status={b.rental_status} labels={RENTAL_STATUS} L={L} /> : <StatusTag status={bookingStatusKey(b, now)} labels={BOOKING_STATUS} L={L} />}
        {waiting.includes(b) && <span className="tag tag-warn" data-testid="host-request-time-left">{answerWithin(b)}</span>}
        {b.ready_for_pickup && b.rental_status === 'not_started' && <span className="tag tag-live">{L('Sedia untuk diambil', 'Ready for pickup')}</span>}
        {b.handover_refused_at && <span className="tag tag-danger">{L('Tidak diserahkan', 'Not handed over')}</span>}
        {placeMarkers(b).map((marker) => (
          <span key={marker} className="tag" data-testid="host-booking-place">{marker}</span>
        ))}
      </span>
    </Link>
  );

  return (
    <>
      <h1 className="h-display text-3xl">{L('Tempahan', 'Bookings')}</h1>

      {waiting.length > 0 && (
        <section className="card" aria-labelledby="requests-title" data-testid="host-requests-waiting">
          <h2 id="requests-title" className="mb-2 text-xl font-bold tracking-tight">{L('Permintaan menunggu jawapan anda', 'Requests waiting for your answer')} ({waiting.length})</h2>
          <p className="mb-2 text-sm text-muted">
            {L(
              'Terima atau tolak setiap permintaan sebelum masanya tamat. Tanpa jawapan, permintaan tamat dan tarikhnya dilepaskan.',
              'Accept or decline each request before its time runs out. With no answer, the request ends and its dates are released.',
            )}
          </p>
          {waiting.map(row)}
        </section>
      )}

      <section className="card" aria-labelledby="current-title">
        <h2 id="current-title" className="mb-2 text-xl font-bold tracking-tight">{L('Akan datang dan sedang disewa', 'Upcoming and on rental')} ({current.length})</h2>
        {current.length === 0 ? <p className="py-2 text-sm text-muted">{L('Tiada tempahan akan datang.', 'No upcoming bookings.')}</p> : current.map(row)}
      </section>

      {others.length > 0 && (
        <section className="card" aria-labelledby="others-title">
          <h2 id="others-title" className="mb-2 text-xl font-bold tracking-tight">{L('Lain-lain', 'Others')} ({others.length})</h2>
          {others.map(row)}
        </section>
      )}
    </>
  );
}
