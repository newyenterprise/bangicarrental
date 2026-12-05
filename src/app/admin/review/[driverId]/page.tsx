import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AdminForm } from '@/components/admin/AdminForm';
import { Disclosure, Empty, PageTitle, Row, Section, StatusTag } from '@/components/admin/ui';
import { actorEmails } from '@/lib/admin/data';
import { BOOKING_STATUS, DOCUMENT_KIND, DRIVER_STATUS, RENTAL_STATUS } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { documentSlot, licenceCovers, missingDocuments } from '@/lib/booking-state';
import { countryName, permitRequired } from '@/lib/countries';
import { getLocale, pick } from '@/lib/i18n/server';
import { UUID } from '@/lib/renter/data';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDate, formatDateTime } from '@/lib/time';
import type { DocumentRow, Driver } from '@/lib/types';
import { decideDriverAction, deleteDriverDocumentsAction, waivePermitAction } from '../actions';

type LinkedBooking = { id: string; reference: string; starts_at: string; ends_at: string; status: string; rental_status: string };

export default async function AdminDriverReviewPage({ params }: PageProps<'/admin/review/[driverId]'>) {
  const { driverId } = await params;
  await requireAdmin(`/admin/review/${driverId}`);
  if (!UUID.test(driverId)) notFound();
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();

  const { data: driverRow } = await db.from('drivers').select('*').eq('id', driverId).maybeSingle();
  if (!driverRow) notFound();
  const driver = driverRow as Driver;
  const [{ data: docRows }, { data: linkRows }, { data: decisions }, emails] = await Promise.all([
    db.from('documents').select('*').eq('driver_id', driver.id).neq('status', 'deleted').order('created_at', { ascending: false }),
    db.from('booking_drivers').select('is_primary, bookings!inner(id, reference, starts_at, ends_at, status, rental_status)').eq('driver_id', driver.id),
    db.from('verification_decisions').select('id, decision, reason, decided_by, created_at').eq('driver_id', driver.id).order('created_at', { ascending: false }).limit(20),
    actorEmails([driver.owner_id, driver.permit_waived_by]),
  ]);
  const documents = (docRows ?? []) as DocumentRow[];
  const active = documents.filter((doc) => doc.status === 'active');
  const lacking = missingDocuments(driver, documents);
  const permitNeeded = permitRequired(driver.licence_country);
  const country = (code: string | null) => (code ? `${countryName(code, locale)} (${code})` : L('Belum diberi', 'Not given yet'));
  const bookings = (linkRows ?? [])
    .map((row) => ({ ...((Array.isArray(row.bookings) ? row.bookings[0] : row.bookings) as LinkedBooking), is_primary: row.is_primary as boolean }))
    .filter((b) => !!b.id)
    .sort((a, b) => b.starts_at.localeCompare(a.starts_at));
  const deciders = await actorEmails((decisions ?? []).map((x) => x.decided_by as string | null));
  const ownerEmail = driver.owner_id ? (emails.get(driver.owner_id) ?? '-') : L('Tiada akaun (tempahan tetamu belum dituntut)', 'No account (guest booking not claimed yet)');
  const day = (value: string | null) => (value ? formatDate(`${value}T12:00:00+08:00`, locale) : '-');
  const hidden = (form: string, extra: Record<string, string> = {}) => ({ driver_id: driver.id, form_id: `${form}-`, ...extra });

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={driver.full_name || L('(tiada nama)', '(no name)')}>
        <Link href="/admin/review" className="btn-plain text-sm underline">
          ← {L('Semakan pemandu', 'Driver review')}
        </Link>
      </PageTitle>

      <Section id="verification" title={L('Pemandu', 'Driver')} aside={<span data-testid="driver-status"><StatusTag status={driver.status} labels={DRIVER_STATUS} L={L} /></span>}>
        <dl className="text-sm">
          <Row label={L('Akaun', 'Account')}>{ownerEmail}</Row>
          <Row label={L('Jenis', 'Kind')}>{driver.is_self ? L('Pemegang akaun', 'Account holder') : L('Pemandu tambahan', 'Additional driver')}</Row>
          <Row label={driver.id_type === 'passport' ? L('Pasport', 'Passport') : 'MyKad'}>{driver.id_number || '-'}</Row>
          <Row label={L('Tarikh lahir', 'Date of birth')}>{day(driver.date_of_birth)}</Row>
          <Row label={L('Telefon', 'Phone')}>{driver.phone || '-'}</Row>
          {driver.is_self && <Row label={L('Alamat', 'Address')}>{driver.address || '-'}</Row>}
          <Row label={L('No. lesen', 'Licence no.')}>{driver.licence_number || '-'}</Row>
          <Row label={L('Lesen tamat', 'Licence expires')}>{day(driver.licence_expiry)}</Row>
          <Row label={L('Warganegara', 'Nationality')}>{country(driver.nationality)}</Row>
          <Row label={L('Negara lesen', 'Licence country')}>{country(driver.licence_country)}</Row>
          <Row label={L('Permit memandu antarabangsa', 'International driving permit')}>
            <span data-testid="driver-permit">
              {!driver.licence_country
                ? L('Negara lesen belum diberi', 'Licence country not given yet')
                : !permitNeeded
                  ? L('Tidak perlu (lesen ASEAN)', 'Not needed (ASEAN licence)')
                  : driver.permit_waived_at
                    ? `${L('Diketepikan', 'Waived')} · ${formatDateTime(driver.permit_waived_at, locale)} · ${driver.permit_waived_by ? (emails.get(driver.permit_waived_by) ?? L('admin', 'admin')) : '-'}`
                    : L('Permit diperlukan', 'Permit needed')}
            </span>
            {driver.permit_waived_at && driver.permit_waived_reason && <span className="mt-1 block text-muted">{driver.permit_waived_reason}</span>}
          </Row>
          {driver.submitted_at && <Row label={L('Dihantar', 'Submitted')}>{formatDateTime(driver.submitted_at, locale)}</Row>}
        </dl>
        <div className="mt-2 flex flex-wrap gap-2">
          {active.map((doc) => (
            <a key={doc.id} href={`/api/documents/${doc.id}`} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm">
              {L(...DOCUMENT_KIND[documentSlot(doc)])} ↗
            </a>
          ))}
          {lacking.map((kind) => (
            <span key={kind} className="tag tag-warn self-center">{L('Tiada', 'Missing')}: {L(...DOCUMENT_KIND[kind])}</span>
          ))}
        </div>
        <p className="field-hint">{L('Pautan dokumen sah selama 60 saat dan setiap bukaan direkodkan dalam audit.', 'Document links last 60 seconds and every view is recorded in the audit log.')}</p>
        {/* The outcome is read from the driver, so it stays on the page after the form that made it is gone. */}
        {(driver.status === 'approved' || driver.status === 'correction_requested') && driver.reviewed_at && (
          <p className="notice mt-2 text-sm" role="status" data-testid="driver-decision">
            {L('Keputusan terakhir', 'Last decision')}: <StatusTag status={driver.status} labels={DRIVER_STATUS} L={L} /> · {formatDateTime(driver.reviewed_at, locale)}
          </p>
        )}
        {driver.status === 'correction_requested' && driver.correction_reason && (
          <p className="notice notice-warn mt-2 text-sm">{L('Pembetulan diminta', 'Correction requested')}: {driver.correction_reason}</p>
        )}
        {driver.status !== 'draft' && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {driver.status !== 'approved' && (
              <AdminForm
                action={decideDriverAction}
                hidden={hidden('approve', { decision: 'approved', seen: driver.updated_at })}
                compact
                fields={[]}
                submitLabel={L('Luluskan pemandu', 'Approve driver')}
                confirm={`${L('Luluskan', 'Approve')} ${driver.full_name}? ${L('Pastikan butiran sepadan dengan dokumen.', 'Make sure the details match the documents.')}`}
                disabled={lacking.length > 0}
              />
            )}
            <Disclosure summary={L('Minta pembetulan', 'Request correction')}>
              <AdminForm
                action={decideDriverAction}
                hidden={hidden('correct', { decision: 'correction_requested', seen: driver.updated_at })}
                compact
                secondary
                submitLabel={L('Hantar permintaan', 'Send request')}
                fields={[{ name: 'reason', label: L('Apa yang perlu dibetulkan (penyewa akan nampak)', 'What needs correcting (the renter will see this)'), type: 'textarea', required: true, rows: 3 }]}
              />
            </Disclosure>
          </div>
        )}
        {driver.status === 'draft' && <Empty>{L('Pemandu ini belum dihantar untuk semakan.', 'This driver has not been submitted for review.')}</Empty>}
        {permitNeeded && !driver.permit_waived_at && (
          <div className="mt-3">
            <Disclosure summary={L('Ketepikan permit', 'Waive the permit')}>
              <p className="field-hint mb-2">
                {L(
                  'Lesen dari luar ASEAN memerlukan permit memandu antarabangsa. Ketepikan hanya jika anda pasti pemandu boleh memandu di Malaysia tanpanya; sebabnya disimpan dalam log audit.',
                  'A licence from outside ASEAN needs an international driving permit. Waive it only when you are sure the driver may drive in Malaysia without one; the reason is kept in the audit log.',
                )}
              </p>
              <AdminForm
                action={waivePermitAction}
                hidden={hidden('waive', { seen: driver.updated_at })}
                compact
                secondary
                submitLabel={L('Ketepikan permit', 'Waive the permit')}
                fields={[
                  {
                    name: 'reason',
                    label: L('Sebab', 'Reason'),
                    type: 'textarea',
                    required: true,
                    rows: 2,
                    // The reason goes to the audit log, which never holds identity or licence numbers.
                    hint: L('Jangan tulis nombor kad pengenalan, pasport atau lesen di sini.', 'Do not write ID, passport or licence numbers here.'),
                  },
                ]}
              />
            </Disclosure>
          </div>
        )}
      </Section>

      <Section id="bookings" title={L('Tempahan yang menggunakan pemandu ini', 'Bookings using this driver')}>
        {bookings.length === 0 && <Empty>{L('Tiada tempahan.', 'No bookings.')}</Empty>}
        {bookings.map((b) => (
          <Link key={b.id} href={`/admin/bookings/${b.id}#verification`} className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 last:border-b-0 hover:bg-mist/50">
            <span>
              <strong className="block">{b.reference}{b.is_primary ? ` · ${L('Utama', 'Main')}` : ''}</strong>
              <span className="block text-sm text-muted">{formatDateTime(b.starts_at, locale)} – {formatDateTime(b.ends_at, locale)}</span>
            </span>
            <span className="flex flex-wrap gap-1">
              <StatusTag status={b.status} labels={BOOKING_STATUS} L={L} />
              <StatusTag status={b.rental_status} labels={RENTAL_STATUS} L={L} />
              {b.status === 'confirmed' && b.rental_status === 'not_started' && !licenceCovers(driver, b.ends_at) && (
                <span className="tag tag-danger">{L('Lesen tamat sebelum pulang', 'Licence ends before return')}</span>
              )}
            </span>
          </Link>
        ))}
      </Section>

      <Section id="history" title={L('Sejarah semakan', 'Review history')}>
        {(decisions ?? []).length === 0 && <Empty>{L('Belum ada keputusan.', 'No decisions yet.')}</Empty>}
        {(decisions ?? []).map((x) => (
          <div key={x.id} className="row-line text-sm">
            <span>
              <StatusTag status={x.decision} labels={DRIVER_STATUS} L={L} />
              {x.reason && <span className="mt-1 block text-muted">{x.reason}</span>}
            </span>
            <span className="text-right font-normal text-muted">
              {formatDateTime(x.created_at, locale)}
              <span className="block">{x.decided_by ? (deciders.get(x.decided_by) ?? L('admin', 'admin')) : '-'}</span>
            </span>
          </div>
        ))}
      </Section>

      {documents.length > 0 && (
        <Section id="documents" title={L('Padam dokumen pengenalan', 'Delete identity documents')}>
          <p className="field-hint mb-3">
            {L('Memadam fail pengenalan, lesen dan permit pemandu ini daripada storan secara kekal dan mengembalikan pemandu kepada draf. Perjanjian bertandatangan dikekalkan.', "Permanently removes this driver's ID, licence and permit files from storage and puts the driver back to draft. Signed agreements are kept.")}
          </p>
          <AdminForm
            action={deleteDriverDocumentsAction}
            hidden={hidden('deldocs')}
            danger
            fields={[]}
            submitLabel={L('Padam dokumen', 'Delete documents')}
            confirm={L('Padam semua dokumen pengenalan dan lesen pemandu ini secara kekal?', 'Permanently delete all ID and licence documents of this driver?')}
          />
        </Section>
      )}
    </div>
  );
}
