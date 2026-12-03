import type { Metadata } from 'next';
import { AdminForm } from '@/components/admin/AdminForm';
import { Row } from '@/components/admin/ui';
import { requireHost } from '@/lib/host/auth';
import { getLocale, pick } from '@/lib/i18n/server';
import { saveHostDetailsAction } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Tetapan hos', 'Host settings') };
}

export default async function HostSettingsPage() {
  const { host } = await requireHost('/host/settings');
  const L = pick(await getLocale());
  // The identity number is only shown as its last four digits: the admin checked it, the host does not need it back.
  const maskedId = host.id_number ? `${'•'.repeat(Math.max(0, host.id_number.length - 4))}${host.id_number.slice(-4)}` : '-';

  return (
    <>
      <h1 className="h-display text-3xl">{L('Tetapan hos', 'Host settings')}</h1>

      <section className="card" aria-labelledby="checked-title">
        <h2 id="checked-title" className="text-lg font-bold">{L('Butiran yang disahkan', 'Verified details')}</h2>
        <p className="mt-1 mb-2 text-sm text-muted">{L('Butiran ini disemak oleh pentadbir. Hubungi kami untuk mengubahnya.', 'These details were checked by the administrator. Contact us to change them.')}</p>
        <dl className="text-sm">
          <Row label={L('Nama penuh', 'Full name')}>{host.legal_name || '-'}</Row>
          <Row label={L('No. MyKad', 'MyKad number')}>{maskedId}</Row>
          <Row label={L('Alamat', 'Address')}>{host.address || '-'}</Row>
          <Row label={L('Poskod', 'Postcode')}>{host.postcode || '-'}</Row>
        </dl>
      </section>

      <section className="card" aria-labelledby="details-title">
        <h2 id="details-title" className="text-lg font-bold">{L('Butiran anda', 'Your details')}</h2>
        <div className="mt-3">
          <AdminForm
            action={saveHostDetailsAction}
            hidden={{ form_id: 'host-details-' }}
            submitLabel={L('Simpan', 'Save')}
            fields={[
              { name: 'display_name', label: L('Nama paparan (dilihat penyewa)', 'Display name (shown to renters)'), required: true, defaultValue: host.display_name },
              { name: 'phone', label: L('Telefon', 'Phone'), type: 'tel', required: true, inputMode: 'tel', defaultValue: host.phone },
              { name: 'bank_name', label: L('Nama bank', 'Bank name'), required: true, defaultValue: host.bank_name },
              { name: 'bank_account_name', label: L('Nama pemegang akaun bank', 'Bank account holder name'), required: true, defaultValue: host.bank_account_name },
              { name: 'bank_account_no', label: L('No. akaun bank', 'Bank account number'), required: true, inputMode: 'numeric', defaultValue: host.bank_account_no },
            ]}
          />
        </div>
      </section>
    </>
  );
}
