import Link from 'next/link';
import { BookingLink, Empty, PageTitle, StatusTag } from '@/components/admin/ui';
import { LISTING_STATUS } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime } from '@/lib/time';
import type { Host, ListingStatus, Vehicle } from '@/lib/types';

const ORDER: ListingStatus[] = ['pending_review', 'listed', 'paused', 'rejected', 'suspended', 'draft'];

/** Every car of every host, with the ones waiting for review first. */
export default async function AdminListingsPage() {
  await requireAdmin('/admin/listings');
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();
  const [{ data: vehicleRows }, { data: hostRows }, models] = await Promise.all([
    db.from('vehicles').select('*').order('updated_at', { ascending: false }),
    db.from('hosts').select('id, display_name, legal_name, is_business'),
    getCarModels(),
  ]);
  const vehicles = (vehicleRows ?? []) as Vehicle[];
  const hosts = new Map(((hostRows ?? []) as Pick<Host, 'id' | 'display_name' | 'legal_name' | 'is_business'>[]).map((h) => [h.id, h]));
  const modelName = (id: string) => models.find((m) => m.id === id)?.name ?? '';
  const hostName = (id: string) => {
    const host = hosts.get(id);
    if (!host) return '-';
    return host.is_business ? L('Perniagaan', 'The business') : host.display_name || host.legal_name || '-';
  };

  const section = (status: ListingStatus) => {
    const list = vehicles.filter((v) => v.listing_status === status);
    // Only the two that matter every day are shown when empty.
    if (list.length === 0 && status !== 'pending_review' && status !== 'listed') return null;
    return (
      <section key={status} className="card" aria-labelledby={`${status}-title`}>
        <h2 id={`${status}-title`} className="text-xl font-bold tracking-tight">{L(...LISTING_STATUS[status])} ({list.length})</h2>
        {list.length === 0 && <Empty>{status === 'pending_review' ? L('Tiada kereta menunggu semakan.', 'No cars waiting for review.') : L('Tiada kereta.', 'No cars.')}</Empty>}
        {list.map((car) => (
          <BookingLink
            key={car.id}
            href={`/admin/listings/${car.id}`}
            title={`${modelName(car.model_id)}${car.registration_no ? ` · ${car.registration_no}` : ''}`}
            meta={`${hostName(car.host_id)} · ${car.daily_rate_sen > 0 ? formatRM(car.daily_rate_sen) : L('harga belum ditetapkan', 'no price yet')} · ${formatDateTime(car.updated_at, locale)}`}
            tags={<StatusTag status={car.listing_status} labels={LISTING_STATUS} L={L} />}
          />
        ))}
      </section>
    );
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Senarai kereta', 'Listings')}>
        <Link href="/admin/listings/new" className="btn btn-sm">+ {L('Kereta untuk perniagaan', 'Car for the business')}</Link>
      </PageTitle>
      {ORDER.map(section)}
    </div>
  );
}
