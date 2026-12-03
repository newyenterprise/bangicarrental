'use client';

import { AdminForm } from '@/components/admin/AdminForm';
import { useL } from '@/lib/i18n/client';
import type { Field } from '@/lib/admin/form';
import { applyAsHostAction } from './actions';

export type ApplyValues = {
  legal_name: string;
  id_number: string;
  display_name: string;
  phone: string;
  address: string;
  postcode: string;
  bank_name: string;
  bank_account_name: string;
  bank_account_no: string;
};

/** The host application form: who you are, where you live, how we pay you, and the terms. */
export function ApplyForm({ initial, accepted, update }: { initial: ApplyValues; accepted: boolean; update: boolean }) {
  const L = useL();
  const fields: Field[] = [
    { name: 'legal_name', label: L('Nama penuh seperti dalam MyKad', 'Full name as on your MyKad'), required: true, defaultValue: initial.legal_name },
    { name: 'id_number', label: L('No. MyKad', 'MyKad number'), required: true, inputMode: 'numeric', defaultValue: initial.id_number, hint: L('12 digit. Hanya admin boleh melihatnya.', '12 digits. Only the admin can see it.') },
    { name: 'display_name', label: L('Nama paparan (dilihat penyewa)', 'Display name (shown to renters)'), required: true, defaultValue: initial.display_name, hint: L('Nama pertama atau nama panggilan anda.', 'Your first name or a nickname.') },
    { name: 'phone', label: L('Telefon', 'Phone'), type: 'tel', required: true, inputMode: 'tel', defaultValue: initial.phone },
    { name: 'address', label: L('Alamat rumah di Bangi', 'Home address in Bangi'), type: 'textarea', rows: 3, required: true, defaultValue: initial.address },
    { name: 'postcode', label: L('Poskod', 'Postcode'), required: true, inputMode: 'numeric', defaultValue: initial.postcode },
    { name: 'bank_name', label: L('Nama bank', 'Bank name'), required: true, defaultValue: initial.bank_name },
    { name: 'bank_account_name', label: L('Nama pemegang akaun bank', 'Bank account holder name'), required: true, defaultValue: initial.bank_account_name },
    { name: 'bank_account_no', label: L('No. akaun bank', 'Bank account number'), required: true, inputMode: 'numeric', defaultValue: initial.bank_account_no, hint: L('Untuk pembayaran kepada anda.', 'Used to pay you.') },
    { name: 'accept_terms', label: L('Saya telah membaca dan bersetuju dengan terma hos di atas.', 'I have read and agree to the host terms above.'), type: 'checkbox', defaultValue: accepted ? 'on' : '' },
  ];
  return (
    <AdminForm
      action={applyAsHostAction}
      hidden={{ form_id: 'apply-' }}
      fields={fields}
      submitLabel={update ? L('Kemas kini permohonan', 'Update application') : L('Hantar permohonan', 'Send application')}
    />
  );
}
