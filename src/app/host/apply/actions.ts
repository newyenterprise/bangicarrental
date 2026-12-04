'use server';

import { revalidatePath } from 'next/cache';
import { GENERIC_ERROR, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { getSessionUser } from '@/lib/auth';
import { enqueueEmail } from '@/lib/email/outbox';
import { APPLICANT_DOCUMENTS, acceptedTerms, activeApplicantDocuments, findHostByUser, isSubmitted } from '@/lib/host/applications';
import { HostApplication } from '@/lib/host/details';
import { normalisePostcode, postcodeAllowed } from '@/lib/host/rules';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';

const SIGN_IN: Msg = ['Sila log masuk dahulu.', 'Please sign in first.'];
const ONLY_BANGI: Msg = ['Buat masa ini hanya penduduk Bangi boleh menjadi hos.', 'For now only Bangi residents can host.'];
const LOCKED: Msg = ['Permohonan ini sudah diputuskan dan tidak boleh diubah di sini.', 'This application has been decided and cannot be changed here.'];
const NEED_TERMS: Msg = ['Tandakan kotak untuk bersetuju dengan terma hos.', 'Tick the box to accept the host terms.'];
const NEED_DOCUMENTS: Msg = [
  'Muat naik MyKad dan bukti alamat sebelum menghantar permohonan.',
  'Upload your MyKad and proof of address before sending your application.',
];

/**
 * Applies to become a host, or sends the application again after a rejection. The person must be
 * signed in. The identity number and bank details are saved on the host record only: they are
 * never written to the audit log or to an email.
 */
export async function applyAsHostAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await getSessionUser();
  if (!user) return { error: SIGN_IN };
  const values = echo(form);

  const fields = [
    'legal_name', 'id_number', 'display_name', 'phone', 'address', 'postcode', 'bank_name', 'bank_account_name', 'bank_account_no',
  ] as const;
  const input = Object.fromEntries(fields.map((name) => [name, str(form, name)]));
  // "43-650" and "43 650" are the same postcode as "43650".
  input.postcode = normalisePostcode(input.postcode);
  const settings = await getSettings();
  // The rule that matters most is named first, so a wrong postcode is never reported as a typo.
  if (input.postcode && !postcodeAllowed(input.postcode, settings.host_postcodes)) return { error: ONLY_BANGI, values };
  const parsed = HostApplication.safeParse(input);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))].join(', ');
    return { error: [`Semak medan ini: ${names}`, `Check these fields: ${names}`], values };
  }
  if (!postcodeAllowed(parsed.data.postcode, settings.host_postcodes)) return { error: ONLY_BANGI, values };
  if (form.get('accept_terms') !== 'on') return { error: NEED_TERMS, values };

  // The host row exists once a document has been uploaded; without one there are no documents.
  const host = await findHostByUser(user.id);
  if (host && host.status !== 'applied' && host.status !== 'rejected') return { error: LOCKED, values };
  const documents = host ? await activeApplicantDocuments(host.id) : new Map<string, string>();
  if (!host || APPLICANT_DOCUMENTS.some((kind) => !documents.has(kind))) return { error: NEED_DOCUMENTS, values };

  const now = new Date().toISOString();
  const { data: updated, error } = await createServiceClient()
    .from('hosts')
    .update({
      ...parsed.data,
      status: 'applied',
      decision_note: '',
      decided_at: null,
      decided_by: null,
      // A waiting application keeps its place in the queue.
      ...acceptedTerms(host, settings.host_terms_version, now),
      updated_at: now,
    })
    .eq('id', host.id)
    .eq('user_id', user.id)
    // A decision made while the form was open must not be overwritten.
    .eq('status', host.status)
    .select('id');
  if (error) return { error: GENERIC_ERROR, values };
  if (!updated?.length) return { error: LOCKED, values };

  // The admin is told once per submission, not each time a pending application is edited.
  const alreadyWaiting = host.status === 'applied' && isSubmitted(host);
  if (!alreadyWaiting) {
    await enqueueEmail({
      dedupeKey: `host_applied:${host.id}:${now}`,
      to: 'admin',
      locale: 'ms',
      template: 'admin_host_applied',
      data: { name: parsed.data.display_name, host_id: host.id },
    });
  }
  // Who applied and whether it is a new application, never the identity number or bank details.
  await audit({ actor: user, action: 'host.applied', entityType: 'host', entityId: host.id, metadata: { resubmitted: host.status === 'rejected' || alreadyWaiting } });
  revalidatePath('/host/apply');
  revalidatePath('/admin/hosts');
  revalidatePath('/admin');
  return {
    ok: ['Permohonan dihantar. Kami akan semak dan maklumkan anda melalui emel.', 'Application sent. We will review it and let you know by email.'],
    values,
  };
}
