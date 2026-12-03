import { BookingLink, Empty, PageTitle } from '@/components/admin/ui';
import { actorEmails } from '@/lib/admin/data';
import { requireAdmin } from '@/lib/auth';
import { getLocale, pick } from '@/lib/i18n/server';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime } from '@/lib/time';

type QueueDriver = { id: string; full_name: string; owner_id: string | null; is_self: boolean; submitted_at: string | null; reviewed_at: string | null };
type NextBooking = { id: string; reference: string; starts_at: string };

/**
 * Drivers are reviewed once per account, so each driver is listed once with the
 * account it belongs to and the soonest upcoming booking that needs them.
 */
export default async function AdminReviewPage() {
  await requireAdmin('/admin/review');
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();
  const select = 'id, full_name, owner_id, is_self, submitted_at, reviewed_at';
  const [{ data: waitingRows }, { data: correctionRows }] = await Promise.all([
    db.from('drivers').select(select).eq('status', 'submitted').order('submitted_at'),
    db.from('drivers').select(select).eq('status', 'correction_requested').order('reviewed_at'),
  ]);
  const waiting = (waitingRows ?? []) as QueueDriver[];
  const corrections = (correctionRows ?? []) as QueueDriver[];
  const all = [...waiting, ...corrections];

  const [emails, { data: links }] = await Promise.all([
    actorEmails(all.map((d) => d.owner_id)),
    all.length
      ? db
          .from('booking_drivers')
          .select('driver_id, bookings!inner(id, reference, starts_at, ends_at, status, rental_status)')
          .in('driver_id', all.map((d) => d.id))
          .eq('bookings.status', 'confirmed')
          .eq('bookings.rental_status', 'not_started')
          .gte('bookings.ends_at', new Date().toISOString())
      : Promise.resolve({ data: [] }),
  ]);
  const soonest = new Map<string, NextBooking>();
  for (const link of links ?? []) {
    const booking = (Array.isArray(link.bookings) ? link.bookings[0] : link.bookings) as NextBooking | null;
    if (!booking) continue;
    const current = soonest.get(link.driver_id as string);
    if (!current || booking.starts_at < current.starts_at) soonest.set(link.driver_id as string, booking);
  }

  const meta = (driver: QueueDriver) => {
    const owner = driver.owner_id ? (emails.get(driver.owner_id) ?? '-') : L('tiada akaun', 'no account');
    const next = soonest.get(driver.id);
    const booking = next
      ? `${next.reference} · ${L('ambil', 'pickup')} ${formatDateTime(next.starts_at, locale)}`
      : L('tiada tempahan akan datang', 'no upcoming booking');
    return `${owner} · ${booking}`;
  };
  const title = (driver: QueueDriver) =>
    `${driver.full_name || L('(tiada nama)', '(no name)')}${driver.is_self ? '' : ` · ${L('pemandu tambahan', 'additional driver')}`}`;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Semakan pemandu', 'Driver review')} />
      <section className="card" aria-labelledby="waiting-title">
        <h2 id="waiting-title" className="text-xl font-bold tracking-tight">{L('Menunggu semakan anda', 'Waiting for your review')} ({waiting.length})</h2>
        {waiting.length === 0 && <Empty>{L('Semua sudah disemak.', 'Everything has been reviewed.')}</Empty>}
        {waiting.map((driver) => (
          <BookingLink key={driver.id} href={`/admin/review/${driver.id}`} title={title(driver)} meta={meta(driver)} tags={<span className="tag tag-warn">{L('Semak', 'Review')}</span>} />
        ))}
      </section>
      <section className="card" aria-labelledby="corrections-title">
        <h2 id="corrections-title" className="text-xl font-bold tracking-tight">{L('Menunggu pembetulan penyewa', 'Waiting on the renter')} ({corrections.length})</h2>
        {corrections.length === 0 && <Empty>{L('Tiada pembetulan tertunggak.', 'No corrections outstanding.')}</Empty>}
        {corrections.map((driver) => (
          <BookingLink key={driver.id} href={`/admin/review/${driver.id}`} title={title(driver)} meta={meta(driver)} tags={<span className="tag tag-danger">{L('Pembetulan diminta', 'Correction requested')}</span>} />
        ))}
      </section>
    </div>
  );
}
