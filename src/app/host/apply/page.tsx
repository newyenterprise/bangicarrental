import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { HostDocumentUpload } from '@/components/host/HostDocumentUpload';
import { requireUser } from '@/lib/auth';
import { activeApplicantDocuments, isSubmitted } from '@/lib/host/applications';
import { getHost } from '@/lib/host/auth';
import { getLocale, pick } from '@/lib/i18n/server';
import { getSettings } from '@/lib/settings';
import { formatDateTime } from '@/lib/time';
import { ApplyForm } from './ApplyForm';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Jadi hos', 'Become a host') };
}

export default async function ApplyPage() {
  await requireUser('/host/apply');
  const locale = await getLocale();
  const L = pick(locale);
  const [session, settings] = await Promise.all([getHost(), getSettings()]);
  const host = session?.host ?? null;
  if (host?.status === 'approved') redirect('/host');

  const documents = host ? await activeApplicantDocuments(host.id) : new Map<string, string>();
  const submitted = host ? isSubmitted(host) : false;
  const waiting = host?.status === 'applied' && submitted;
  // Terms are accepted again after a rejection or when the terms have a new version.
  const accepted = waiting && host?.terms_version === settings.host_terms_version;
  const terms = ((locale === 'en' ? settings.host_terms_en : settings.host_terms_ms) || settings.host_terms_ms || settings.host_terms_en).trim();

  return (
    <>
      <h1 className="h-display text-3xl">{L('Jadi hos', 'Become a host')}</h1>

      {host?.status === 'suspended' && (
        <div className="notice notice-danger" role="alert" data-testid="host-status">
          <strong>{L('Akaun hos anda digantung', 'Your host account is suspended')}</strong>
          {host.decision_note && <p className="mt-1 whitespace-pre-line">{host.decision_note}</p>}
          <p className="mt-1 text-sm">{L('Hubungi kami jika anda fikir ini satu kesilapan.', 'Contact us if you think this is a mistake.')}</p>
        </div>
      )}

      {host?.status !== 'suspended' && (
        <>
          <p className="leading-relaxed text-muted">
            {L(
              'Hos ialah penduduk Bangi yang menyenaraikan kereta sendiri untuk disewa. Mohon di bawah dan kami akan semak dokumen anda.',
              'Hosts are Bangi residents who list their own car for rent. Apply below and we will check your documents.',
            )}
          </p>

          {host?.status === 'rejected' && (
            <div className="notice notice-danger" role="alert" data-testid="host-status">
              <strong>{L('Permohonan anda tidak diluluskan', 'Your application was not approved')}</strong>
              {host.decision_note && <p className="mt-1 whitespace-pre-line">{host.decision_note}</p>}
              <p className="mt-1 text-sm">{L('Anda boleh membetulkan butiran dan memohon semula.', 'You can correct your details and apply again.')}</p>
            </div>
          )}
          {waiting && (
            <div className="notice notice-warn" role="status" data-testid="host-status">
              <strong>{L('Permohonan anda sedang disemak', 'Your application is being reviewed')}</strong>
              <p className="mt-1 text-sm">
                {L('Dihantar', 'Sent')} {host.terms_accepted_at ? formatDateTime(host.terms_accepted_at, locale) : ''}. {L('Kami akan emel keputusan. Anda masih boleh mengemas kini butiran di bawah.', 'We will email the decision. You can still update your details below.')}
              </p>
            </div>
          )}

          <section className="card" aria-labelledby="terms-title">
            <h2 id="terms-title" className="text-lg font-bold">{L('Terma hos', 'Host terms')}</h2>
            <p className="mt-1 text-xs text-muted">{L('Versi', 'Version')} {settings.host_terms_version}</p>
            {terms ? (
              <div className="mt-2 max-h-72 overflow-y-auto text-sm leading-relaxed whitespace-pre-line" tabIndex={0}>{terms}</div>
            ) : (
              <p className="mt-2 text-sm text-muted">{L('Terma hos akan disediakan oleh pentadbir.', 'The host terms will be provided by the administrator.')}</p>
            )}
          </section>

          <section className="card" aria-labelledby="documents-title">
            <h2 id="documents-title" className="text-lg font-bold">{L('Dokumen', 'Documents')}</h2>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              {L(
                'Gambar yang jelas dan penuh. Bukti alamat boleh jadi bil utiliti terkini. JPG, PNG, HEIC atau PDF, sehingga 10 MB.',
                'A clear photo of the whole document. Proof of address can be a recent utility bill. JPG, PNG, HEIC or PDF, up to 10 MB.',
              )}
            </p>
            <div className="mt-3 space-y-3">
              <HostDocumentUpload kind="mykad" label={L('MyKad (depan)', 'MyKad (front)')} documentId={documents.get('mykad') ?? null} />
              <HostDocumentUpload kind="address_proof" label={L('Bukti alamat', 'Proof of address')} documentId={documents.get('address_proof') ?? null} />
            </div>
          </section>

          <section className="card" aria-labelledby="details-title">
            <h2 id="details-title" className="text-lg font-bold">{L('Butiran anda', 'Your details')}</h2>
            <p className="mt-1 mb-4 text-sm text-muted">
              {L(`Buat masa ini hanya penduduk Bangi boleh menjadi hos. Poskod diterima: ${settings.host_postcodes.join(', ')}.`, `For now only Bangi residents can host. Accepted postcodes: ${settings.host_postcodes.join(', ')}.`)}
            </p>
            <ApplyForm
              update={waiting}
              accepted={accepted}
              initial={{
                legal_name: host?.legal_name ?? '',
                id_number: host?.id_number ?? '',
                display_name: host?.display_name ?? '',
                phone: host?.phone ?? '',
                address: host?.address ?? '',
                postcode: host?.postcode ?? '',
                bank_name: host?.bank_name ?? '',
                bank_account_name: host?.bank_account_name ?? '',
                bank_account_no: host?.bank_account_no ?? '',
              }}
            />
          </section>
        </>
      )}
    </>
  );
}
