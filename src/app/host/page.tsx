import type { Metadata } from 'next';
import Link from 'next/link';
import { StatusTag } from '@/components/admin/ui';
import { LISTING_STATUS } from '@/lib/admin/labels';
import { requireHost } from '@/lib/host/auth';
import { listHostVehicles } from '@/lib/host/data';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Kereta saya', 'My cars') };
}

/** The host's own cars (row level security limits the rows to theirs) and a way to add another. */
export default async function HostHomePage() {
  const { host } = await requireHost('/host');
  const L = pick(await getLocale());
  const [cars, models] = await Promise.all([listHostVehicles(), getCarModels()]);
  const modelName = (id: string) => models.find((m) => m.id === id)?.name ?? '';

  return (
    <>
      <h1 className="h-display text-3xl">{L('Kereta saya', 'My cars')}</h1>
      <p className="text-sm text-muted" data-testid="host-approved">
        {L(`Anda hos yang diluluskan, ${host.display_name}.`, `You are an approved host, ${host.display_name}.`)}
      </p>

      <section className="card" aria-labelledby="cars-title">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 id="cars-title" className="text-xl font-bold tracking-tight">{L('Kereta', 'Cars')} ({cars.length})</h2>
          <Link href="/host/cars/new" className="btn btn-sm">+ {L('Tambah kereta', 'Add a car')}</Link>
        </div>
        {cars.length === 0 && (
          <p className="py-2 text-sm text-muted">
            {L('Belum ada kereta. Tambah kereta pertama anda, muat naik gambar dan dokumen, kemudian hantar untuk semakan.', 'No cars yet. Add your first car, upload photos and papers, then send it for review.')}
          </p>
        )}
        {cars.map((car) => (
          <Link key={car.id} href={`/host/cars/${car.id}`} className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 last:border-b-0 hover:bg-mist/50" data-testid="host-car">
            <span>
              <strong className="block">{modelName(car.model_id)}{car.registration_no ? ` · ${car.registration_no}` : ''}</strong>
              <span className="block text-sm text-muted">{car.daily_rate_sen > 0 ? `${formatRM(car.daily_rate_sen)} / 24 ${L('jam', 'hours')}` : L('Harga belum ditetapkan', 'Price not set yet')}</span>
            </span>
            <StatusTag status={car.listing_status} labels={LISTING_STATUS} L={L} />
          </Link>
        ))}
      </section>

      <p>
        <Link href="/host/settings" className="btn btn-secondary">{L('Tetapan hos', 'Host settings')}</Link>
      </p>
    </>
  );
}
