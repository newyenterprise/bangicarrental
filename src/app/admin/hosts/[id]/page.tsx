import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AdminForm } from '@/components/admin/AdminForm';
import { Disclosure, Empty, PageTitle, Row, Section, StatusTag } from '@/components/admin/ui';
import { actorEmails } from '@/lib/admin/data';
import { HOST_DOCUMENT_KIND, HOST_STATUS } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { APPLICANT_DOCUMENTS, OWN_APPLICATION_MESSAGE, activeApplicantDocuments, isSubmitted } from '@/lib/host/applications';
import { hostCancellationFlag, hostCancellationWindowStart } from '@/lib/host/rules';
import { getSettings } from '@/lib/settings';
import { getLocale, pick } from '@/lib/i18n/server';
import { UUID } from '@/lib/renter/data';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime } from '@/lib/time';
import type { Host } from '@/lib/types';
import { decideHostAction } from '../actions';

export default async function AdminHostPage({ params }: PageProps<'/admin/hosts/[id]'>) {
  const { id } = await params;
  const actor = await requireAdmin(`/admin/hosts/${id}`);
  if (!UUID.test(id)) notFound();
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();

  const { data } = await db.from('hosts').select('*').eq('id', id).maybeSingle();
  // The business has no account and nothing to decide.
  if (!data || data.is_business) notFound();
  const host = data as Host;
  const settings = await getSettings();
  const now = new Date();
  const [documents, emails, { count: carCount }, { data: cancelledRows }] = await Promise.all([
    activeApplicantDocuments(host.id),
    actorEmails([host.user_id, host.decided_by]),
    db.from('vehicles').select('id', { count: 'exact', head: true }).eq('host_id', host.id),
    // The host's own cancellations within the window of the settings, newest first.
    db
      .from('bookings')
      .select('id, reference, cancelled_at, cancellation_reason')
      .eq('host_id', host.id)
      .eq('cancelled_by', 'host')
      .gt('cancelled_at', hostCancellationWindowStart(now, settings.host_cancel_flag_days).toISOString())
      .order('cancelled_at', { ascending: false }),
  ]);
  const cancellations = (cancelledRows ?? []) as { id: string; reference: string; cancelled_at: string; cancellation_reason: string | null }[];
  const flagged = hostCancellationFlag(cancellations.map((c) => new Date(c.cancelled_at)), now, settings.host_cancel_flag_count, settings.host_cancel_flag_days);
  const complete = APPLICANT_DOCUMENTS.every((kind) => documents.has(kind));
  const submitted = isSubmitted(host);
  const own = host.user_id === actor.id;
  const hidden = (form: string, decision: string) => ({ host_id: host.id, decision, seen: host.updated_at, form_id: `${form}-` });
  const name = host.display_name || host.legal_name || L('(tiada nama)', '(no name)');

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={name}>
        <Link href="/admin/hosts" className="btn-plain text-sm underline">← {L('Hos', 'Hosts')}</Link>
      </PageTitle>

      <Section id="application" title={L('Permohonan', 'Application')} aside={<span data-testid="host-status"><StatusTag status={host.status} labels={HOST_STATUS} L={L} /></span>}>
        {host.status === 'applied' && !submitted && <p className="notice notice-warn mb-3 text-sm">{L('Pemohon baru memuat naik dokumen dan belum menghantar permohonan.', 'The applicant has only uploaded documents and has not sent the application yet.')}</p>}
        <dl className="text-sm">
          <Row label={L('Akaun', 'Account')}>{host.user_id ? (emails.get(host.user_id) ?? '-') : '-'}</Row>
          <Row label={L('Nama penuh', 'Full name')}>{host.legal_name || '-'}</Row>
          <Row label={L('No. MyKad', 'MyKad number')}>{host.id_number || '-'}</Row>
          <Row label={L('Nama paparan', 'Display name')}>{host.display_name || '-'}</Row>
          <Row label={L('Telefon', 'Phone')}>{host.phone || '-'}</Row>
          <Row label={L('Alamat', 'Address')}>{host.address || '-'}</Row>
          <Row label={L('Poskod', 'Postcode')}>{host.postcode || '-'}</Row>
          <Row label={L('Bank', 'Bank')}>{host.bank_name || '-'}</Row>
          <Row label={L('Nama akaun bank', 'Account holder')}>{host.bank_account_name || '-'}</Row>
          <Row label={L('No. akaun bank', 'Account number')}>{host.bank_account_no || '-'}</Row>
          <Row label={L('Terma diterima', 'Terms accepted')}>
            {host.terms_accepted_at ? `${formatDateTime(host.terms_accepted_at, locale)} · v${host.terms_version ?? '-'}` : '-'}
          </Row>
          <Row label={L('Kereta', 'Cars')}>{carCount ?? 0}</Row>
        </dl>
        <div className="mt-3 flex flex-wrap gap-2">
          {APPLICANT_DOCUMENTS.map((kind) =>
            documents.has(kind) ? (
              <a key={kind} href={`/api/host/documents/${documents.get(kind)}`} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm">
                {L(...HOST_DOCUMENT_KIND[kind])} ↗
              </a>
            ) : (
              <span key={kind} className="tag tag-warn self-center">{L('Tiada', 'Missing')}: {L(...HOST_DOCUMENT_KIND[kind])}</span>
            ),
          )}
        </div>
        <p className="field-hint">{L('Pautan dokumen sah selama 60 saat dan setiap bukaan direkodkan dalam audit.', 'Document links last 60 seconds and every view is recorded in the audit log.')}</p>
        {host.decided_at && (
          <p className="mt-3 text-sm text-muted">
            {L('Keputusan terakhir', 'Last decision')}: {formatDateTime(host.decided_at, locale)} · {host.decided_by ? (emails.get(host.decided_by) ?? L('admin', 'admin')) : '-'}
            {host.decision_note && <span className="mt-1 block whitespace-pre-line text-ink">{host.decision_note}</span>}
          </p>
        )}
      </Section>

      <Section
        id="cancellations"
        title={`${L('Pembatalan oleh hos', 'Cancellations by the host')} (${cancellations.length})`}
        aside={flagged ? <span className="tag tag-warn" data-testid="host-flagged">{L('Ditandakan', 'Flagged')}</span> : undefined}
      >
        <p className="mb-1 text-sm text-muted">
          {L(
            `Dalam ${settings.host_cancel_flag_days} hari lepas. Hos ditandakan pada ${settings.host_cancel_flag_count} pembatalan.`,
            `Within the last ${settings.host_cancel_flag_days} days. A host is flagged at ${settings.host_cancel_flag_count} cancellations.`,
          )}
        </p>
        {cancellations.length === 0 && <Empty>{L('Tiada pembatalan.', 'No cancellations.')}</Empty>}
        <ul>
          {cancellations.map((c) => (
            <li key={c.id} className="border-b border-line-soft py-3 text-sm last:border-b-0" data-testid="host-cancellation">
              <Link href={`/admin/bookings/${c.id}`} className="font-bold underline">{c.reference}</Link>
              <span className="text-muted"> · {formatDateTime(c.cancelled_at, locale)}</span>
              <span className="mt-1 block whitespace-pre-line">{c.cancellation_reason || '-'}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section id="decision" title={L('Keputusan', 'Decision')}>
        {/* The outcome is read from the host row, so it stays on the page after the form that made it is gone. */}
        {host.decided_at && host.status !== 'applied' && (
          <p className="notice mb-3 text-sm" role="status" data-testid="host-decision">
            {L('Keputusan terakhir', 'Last decision')}: <StatusTag status={host.status} labels={HOST_STATUS} L={L} /> · {formatDateTime(host.decided_at, locale)}
          </p>
        )}
        {own && <p className="notice notice-warn text-sm" data-testid="own-application">{L(...OWN_APPLICATION_MESSAGE)}</p>}
        {!own && host.status === 'rejected' && <Empty>{L('Permohonan ini ditolak. Pemohon boleh memohon semula, kemudian ia muncul di sini.', 'This application was rejected. The applicant can apply again and it will appear here.')}</Empty>}
        {!own && (host.status === 'applied' || host.status === 'suspended') && (
          <AdminForm
            action={decideHostAction}
            hidden={hidden('approve', 'approved')}
            compact
            fields={[]}
            submitLabel={host.status === 'suspended' ? L('Buka semula hos', 'Reinstate host') : L('Luluskan hos', 'Approve host')}
            confirm={`${host.status === 'suspended' ? L('Buka semula', 'Reinstate') : L('Luluskan', 'Approve')} ${name}? ${L('Pastikan butiran sepadan dengan dokumen.', 'Make sure the details match the documents.')}`}
            disabled={!complete || (host.status === 'applied' && !submitted)}
          />
        )}
        {!own && host.status === 'applied' && (
          <Disclosure summary={L('Tolak permohonan', 'Reject application')}>
            <AdminForm
              action={decideHostAction}
              hidden={hidden('reject', 'rejected')}
              compact
              secondary
              submitLabel={L('Tolak', 'Reject')}
              fields={[{ name: 'note', label: L('Sebab (pemohon akan nampak)', 'Reason (the applicant will see this)'), type: 'textarea', required: true, rows: 3 }]}
            />
          </Disclosure>
        )}
        {!own && host.status === 'approved' && (
          <Disclosure summary={L('Gantung hos', 'Suspend host')}>
            <AdminForm
              action={decideHostAction}
              hidden={hidden('suspend', 'suspended')}
              compact
              danger
              submitLabel={L('Gantung', 'Suspend')}
              confirm={L('Gantung hos ini? Kereta mereka tidak lagi dipaparkan.', 'Suspend this host? Their cars are no longer shown.')}
              fields={[{ name: 'note', label: L('Sebab (hos akan nampak)', 'Reason (the host will see this)'), type: 'textarea', required: true, rows: 3 }]}
            />
          </Disclosure>
        )}
      </Section>
    </div>
  );
}
