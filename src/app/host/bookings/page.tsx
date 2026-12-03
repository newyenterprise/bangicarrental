import type { Metadata } from 'next';
import Link from 'next/link';
import { StatusTag } from '@/components/admin/ui';
import { BOOKING_STATUS, RENTAL_STATUS } from '@/lib/admin/labels';
import { requireHost } from '@/lib/host/auth';
import { listHostBookings, listHostVehicles } from '@/lib/host/data';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatDateTime } from '@/lib/time';
import type { HostBooking } from '@/lib/types';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Tempahan', 'Bookings') };
}

/** Bookings on the host's own cars, from the host_bookings view: what is coming up or on rental first, then the rest. */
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
  const current = bookings.filter((b) => b.status === 'confirmed' && b.rental_status !== 'returned');
  const others = bookings.filter((b) => !current.includes(b)).reverse();

  const row = (b: HostBooking) => (
    <Link key={b.id} href={`/host/bookings/${b.id}`} className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 last:border-b-0 hover:bg-mist/50" data-testid="host-booking">
      <span>
        <strong className="block">{b.reference} · {carName(b.vehicle_id)}</strong>
        <span className="block text-sm text-muted">{formatDateTime(b.starts_at, locale)} → {formatDateTime(b.ends_at, locale)}</span>
      </span>
      <span className="flex flex-wrap gap-1">
        {b.status === 'confirmed' ? <StatusTag status={b.rental_status} labels={RENTAL_STATUS} L={L} /> : <StatusTag status={b.status} labels={BOOKING_STATUS} L={L} />}
        {b.ready_for_pickup && b.rental_status === 'not_started' && <span className="tag tag-live">{L('Sedia untuk diambil', 'Ready for pickup')}</span>}
        {b.handover_refused_at && <span className="tag tag-danger">{L('Tidak diserahkan', 'Not handed over')}</span>}
      </span>
    </Link>
  );

  return (
    <>
      <h1 className="h-display text-3xl">{L('Tempahan', 'Bookings')}</h1>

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
