import { BookingLink, Empty, PageTitle } from '@/components/admin/ui';
import { actorEmails } from '@/lib/admin/data';
import { requireAdmin } from '@/lib/auth';
import { isSubmitted } from '@/lib/host/applications';
import { getLocale, pick } from '@/lib/i18n/server';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime } from '@/lib/time';
import type { Host } from '@/lib/types';

/**
 * Applications wait for a decision once they have been sent (the terms accepted). A person who has only
 * uploaded a document is not listed. The business host has no account and is not listed.
 */
export default async function AdminHostsPage() {
  await requireAdmin('/admin/hosts');
  const locale = await getLocale();
  const L = pick(locale);
  const { data } = await createServiceClient().from('hosts').select('*').eq('is_business', false).order('terms_accepted_at', { ascending: true, nullsFirst: false });
  const hosts = (data ?? []) as Host[];
  const waiting = hosts.filter((h) => h.status === 'applied' && isSubmitted(h));
  const approved = hosts.filter((h) => h.status === 'approved');
  const suspended = hosts.filter((h) => h.status === 'suspended');
  const rejected = hosts.filter((h) => h.status === 'rejected');
  const emails = await actorEmails([...waiting, ...approved, ...suspended, ...rejected].map((h) => h.user_id));

  const title = (host: Host) => host.display_name || host.legal_name || L('(tiada nama)', '(no name)');
  const meta = (host: Host) => `${host.user_id ? (emails.get(host.user_id) ?? '-') : '-'}${host.postcode ? ` · ${host.postcode}` : ''}`;
  const section = (id: string, heading: string, list: Host[], empty: string, tag: (host: Host) => React.ReactNode) => (
    <section className="card" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="text-xl font-bold tracking-tight">{heading} ({list.length})</h2>
      {list.length === 0 && <Empty>{empty}</Empty>}
      {list.map((host) => (
        <BookingLink key={host.id} href={`/admin/hosts/${host.id}`} title={title(host)} meta={meta(host)} tags={tag(host)} />
      ))}
    </section>
  );

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Hos', 'Hosts')} />
      {section('waiting', L('Menunggu keputusan anda', 'Waiting for your decision'), waiting, L('Tiada permohonan menunggu.', 'No applications waiting.'), (host) => (
        <span className="tag tag-warn">{host.terms_accepted_at ? formatDateTime(host.terms_accepted_at, locale) : L('Semak', 'Review')}</span>
      ))}
      {section('approved', L('Hos diluluskan', 'Approved hosts'), approved, L('Belum ada hos.', 'No hosts yet.'), () => <span className="tag tag-live">{L('Diluluskan', 'Approved')}</span>)}
      {suspended.length > 0 &&
        section('suspended', L('Digantung', 'Suspended'), suspended, '', () => <span className="tag tag-danger">{L('Digantung', 'Suspended')}</span>)}
      {rejected.length > 0 &&
        section('rejected', L('Ditolak', 'Rejected'), rejected, '', () => <span className="tag tag-danger">{L('Ditolak', 'Rejected')}</span>)}
    </div>
  );
}
