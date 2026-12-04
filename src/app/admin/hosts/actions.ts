'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { INVALID_INPUT, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { ownerContact } from '@/lib/drivers';
import { enqueueEmail } from '@/lib/email/outbox';
import { APPLICANT_DOCUMENTS, activeApplicantDocuments, OWN_APPLICATION_MESSAGE, canDecideHost, isHostDecision, isSubmitted } from '@/lib/host/applications';
import { postcodeAllowed } from '@/lib/host/rules';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import type { Host } from '@/lib/types';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const Uuid = z.string().uuid();
const CHANGED: Msg = [
  'Pemohon telah mengubah permohonan sejak halaman dibuka. Muat semula dan semak semula.',
  'The applicant changed the application since the page was opened. Reload and check again.',
];

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

/**
 * Approve, reject or suspend a host. A note is required unless approving; the host sees it in
 * their email and on the apply page. The form carries the host's updated_at as seen on the page, so
 * an application changed after the page was opened is never approved unseen. The audit entry records
 * who decided what and the previous status; never the identity number, bank details or the note.
 */
export async function decideHostAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const hostId = Uuid.safeParse(form.get('host_id'));
  const decision = str(form, 'decision');
  const note = str(form, 'note').slice(0, 2000);
  const seen = str(form, 'seen');
  if (!hostId.success || !seen || !isHostDecision(decision)) return { error: INVALID_INPUT, values };
  if (decision !== 'approved' && note.length < 5) {
    return { error: ['Tulis sebabnya. Hos akan nampak mesej ini.', 'Write the reason. The host will see this message.'], values };
  }

  const db = createServiceClient();
  const { data } = await db.from('hosts').select('*').eq('id', hostId.data).maybeSingle();
  const host = data as Host | null;
  // The business host has no account and is never decided on.
  if (!host || host.is_business || !host.user_id) return { error: INVALID_INPUT, values };
  // An admin who is also an applicant cannot approve themselves.
  if (host.user_id === actor.id) return { error: OWN_APPLICATION_MESSAGE, values };
  if (host.status === decision) return { warn: ['Keputusan ini sudah direkodkan.', 'This decision was already recorded.'] };
  if (!canDecideHost(host.status, decision)) {
    return { error: ['Keputusan ini tidak boleh dibuat untuk status semasa hos.', 'This decision cannot be made for the host’s current status.'], values };
  }
  if (new Date(host.updated_at).getTime() !== new Date(seen).getTime()) return { error: CHANGED, values };
  if (decision === 'approved') {
    if (host.status === 'applied' && !isSubmitted(host)) {
      return { error: ['Pemohon belum menghantar permohonan.', 'The applicant has not sent the application yet.'], values };
    }
    // The allowed postcodes can change while an application waits (or a host is suspended): checked again here.
    if (!postcodeAllowed(host.postcode, (await getSettings()).host_postcodes)) {
      return {
        error: [
          'Poskod hos ini tiada lagi dalam senarai poskod yang dibenarkan (Tetapan), jadi hos tidak boleh diluluskan.',
          'This host’s postcode is no longer on the list of allowed postcodes (Settings), so the host cannot be approved.',
        ],
        values,
      };
    }
    const documents = await activeApplicantDocuments(host.id);
    if (APPLICANT_DOCUMENTS.some((kind) => !documents.has(kind))) {
      return { error: ['MyKad dan bukti alamat belum dimuat naik. Tolak permohonan dengan sebab.', 'The MyKad and proof of address are not uploaded. Reject the application with a reason instead.'], values };
    }
  }

  const decidedAt = new Date().toISOString();
  const { data: updated } = await db
    .from('hosts')
    .update({
      status: decision,
      decision_note: decision === 'approved' ? '' : note,
      decided_at: decidedAt,
      decided_by: actor.id,
      updated_at: decidedAt,
    })
    .eq('id', host.id)
    // Nothing may have changed since it was read (a save or an upload moves updated_at).
    .eq('status', host.status)
    .eq('updated_at', host.updated_at)
    .select('id');
  if (!updated?.length) return { error: CHANGED, values };
  await audit({ actor, action: `host.${decision}`, entityType: 'host', entityId: host.id, metadata: { from: host.status } });

  // The host is told in their own language. A failed lookup never undoes the decision.
  try {
    const contact = await ownerContact(host.user_id);
    if (contact) {
      await enqueueEmail({
        dedupeKey: `host_${decision}:${host.id}:${decidedAt}`,
        to: contact.email,
        locale: contact.locale,
        template: decision === 'approved' ? 'host_approved' : decision === 'rejected' ? 'host_rejected' : 'host_suspended',
        data: { name: host.display_name || host.legal_name, note },
      });
    }
  } catch {
    console.error('[host] could not queue the decision email', decision);
  }

  revalidatePath('/admin/hosts');
  revalidatePath(`/admin/hosts/${host.id}`);
  revalidatePath('/admin');
  revalidatePath('/host', 'layout');
  revalidatePath('/cars', 'layout');
  return {
    ok:
      decision === 'approved'
        ? ['Hos diluluskan dan dimaklumkan melalui emel.', 'Host approved and emailed.']
        : decision === 'rejected'
          ? ['Permohonan ditolak dan pemohon dimaklumkan melalui emel.', 'Application rejected and the applicant emailed.']
          : ['Hos digantung dan dimaklumkan melalui emel.', 'Host suspended and emailed.'],
  };
}
