'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { GENERIC_ERROR, INVALID_INPUT, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { ensureAgreementCurrent, type EnsureResult } from '@/lib/agreements';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { driverCountriesComplete, missingDocuments } from '@/lib/booking-state';
import { permitRequired } from '@/lib/countries';
import { ownerContact, upcomingBookingsOfDriver } from '@/lib/drivers';
import { enqueueEmail } from '@/lib/email/outbox';
import { deleteDriverDocuments } from '@/lib/retention';
import { createServiceClient } from '@/lib/supabase/server';
import type { DocumentRow } from '@/lib/types';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];
const Uuid = z.string().uuid();
const NO_TEMPLATE: Msg = [
  'Pemandu diluluskan, tetapi tiada perjanjian diterbitkan. Terbitkan templat di Admin > Perjanjian supaya penyewa boleh menandatangani.',
  'Driver approved, but no agreement is published. Publish a template in Admin > Agreement so the renter can sign.',
];
const CHANGED: Msg = [
  'Penyewa telah mengubah pemandu ini sejak halaman dibuka. Muat semula dan semak semula.',
  'The renter changed this driver since the page was opened. Reload and check again.',
];
/** The decision did not happen, but its row in the driver's review history could not be taken back. */
const ROLLBACK_FAILED = (id: string): Msg => [
  `Keputusan tidak dibuat dan pemandu tidak berubah. Rekod keputusan ${id} tidak dapat dibuang, jadi sejarah semakan mungkin menunjukkannya; abaikan rekod itu. Muat semula dan semak semula.`,
  `The decision was not made and the driver did not change. Decision record ${id} could not be taken back, so the review history may show it; disregard that record. Reload and check again.`,
];

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

function refresh(driverId: string) {
  revalidatePath('/admin/review');
  revalidatePath(`/admin/review/${driverId}`);
  revalidatePath('/admin');
}

/**
 * Approve a driver, or ask for a correction with a reason the renter will see.
 * The driver is checked once for the account: an approval makes every confirmed,
 * not-started booking that uses the driver ready for its agreement. The form carries
 * the driver's updated_at as seen on the page, so a change made by the renter
 * after the page was opened is never approved unseen.
 */
export async function decideDriverAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const driverId = Uuid.safeParse(form.get('driver_id'));
  const decision = str(form, 'decision');
  const reason = str(form, 'reason').slice(0, 2000);
  const seen = str(form, 'seen');
  if (!driverId.success || !seen || !['approved', 'correction_requested'].includes(decision)) return { error: INVALID_INPUT, values };
  if (decision === 'correction_requested' && reason.length < 5) {
    return { error: ['Tulis apa yang perlu dibetulkan. Penyewa akan nampak mesej ini.', 'Write what needs correcting. The renter will see this message.'], values };
  }

  const db = createServiceClient();
  const { data: driver } = await db
    .from('drivers')
    .select('id, owner_id, full_name, status, updated_at, nationality, licence_country, permit_waived_at')
    .eq('id', driverId.data)
    .maybeSingle();
  if (!driver) return { error: INVALID_INPUT, values };
  if (driver.status === 'draft') return { error: ['Pemandu ini belum menghantar butiran.', 'This driver has not submitted their details yet.'], values };
  if (driver.status === decision) return { warn: ['Keputusan ini sudah direkodkan.', 'This decision was already recorded.'] };
  if (new Date(driver.updated_at).getTime() !== new Date(seen).getTime()) return { error: CHANGED, values };
  if (decision === 'approved') {
    // A passport driver submitted before the countries were asked has neither: whether a permit is needed is not
    // known, so the renter adds them first (a backfilled MyKad driver is Malaysian with a Malaysian licence).
    if (!driverCountriesComplete(driver)) {
      return {
        error: [
          'Pemandu ini belum memberi kewarganegaraan dan negara lesen, jadi keperluan permit memandu antarabangsa tidak dapat disemak. Minta pembetulan supaya penyewa menambahnya.',
          'This driver has not given their nationality and licence country, so whether they need an international driving permit cannot be checked. Request a correction so the renter adds them.',
        ],
        values,
      };
    }
    const { data: docs } = await db.from('documents').select('*').eq('driver_id', driver.id).eq('status', 'active');
    const lacking = missingDocuments(driver, (docs ?? []) as DocumentRow[]);
    if (lacking.length === 1 && lacking[0] === 'permit') {
      // A licence from outside ASEAN: the permit is uploaded, or waived with a reason, before the driver is approved.
      return {
        error: [
          'Lesen ini dari luar ASEAN dan memerlukan permit memandu antarabangsa. Minta pembetulan, atau ketepikan permit dengan sebab.',
          'This licence is from outside ASEAN and needs an international driving permit. Request a correction, or waive the permit with a reason.',
        ],
        values,
      };
    }
    if (lacking.length > 0) {
      return { error: ['Pemandu ini belum memuat naik semua dokumen yang diperlukan. Minta pembetulan.', 'This driver has not uploaded every document needed. Request a correction instead.'], values };
    }
  }

  // The decision is recorded first: if that fails, nothing has changed and the admin sees an error.
  const { data: row, error } = await db
    .from('verification_decisions')
    .insert({ driver_id: driver.id, decision, reason: decision === 'correction_requested' ? reason : null, decided_by: actor.id })
    .select('id')
    .single();
  if (error || !row) return { error: GENERIC_ERROR, values };

  const decidedAt = new Date().toISOString();
  const { data: updated, error: updateError } = await db
    .from('drivers')
    .update({
      status: decision,
      correction_reason: decision === 'correction_requested' ? reason : null,
      reviewed_at: decidedAt,
      reviewed_by: actor.id,
      updated_at: decidedAt,
    })
    .eq('id', driver.id)
    // Nothing may have changed since it was read (a save or an upload moves updated_at).
    .eq('status', driver.status)
    .eq('updated_at', driver.updated_at)
    .select('id');
  if (updateError || !updated?.length) {
    // The driver was not changed, so the decision did not happen: its row is taken back. When that fails too, the
    // admin is told, and the audit log records which row is left without a change to the driver.
    const { data: removed, error: rollbackError } = await db.from('verification_decisions').delete().eq('id', row.id).select('id');
    if (rollbackError || !removed?.length) {
      console.error('[review] decision row left after a failed decision', row.id, rollbackError?.code ?? 'no row');
      await audit({ actor, action: 'driver.decision_rollback_failed', entityType: 'driver', entityId: driver.id, metadata: { decision_id: row.id, decision } });
      return { error: ROLLBACK_FAILED(row.id), values };
    }
    return { error: updateError ? GENERIC_ERROR : CHANGED, values };
  }
  // The audit entry records who decided what, never the identity number or document contents.
  await audit({ actor, action: decision === 'approved' ? 'driver.approved' : 'driver.correction_requested', entityType: 'driver', entityId: driver.id });

  // The renter hears about the driver on their account, not about one booking. A failed lookup or
  // email must not stop the agreements below: the decision is already saved and cannot be retried.
  try {
    const contact = await ownerContact(driver.owner_id);
    if (contact) {
      await enqueueEmail({
        dedupeKey: `${decision === 'approved' ? 'driver_approved' : 'correction'}:${row.id}`,
        to: contact.email,
        locale: contact.locale,
        template: decision === 'approved' ? 'driver_approved' : 'correction_requested',
        data: decision === 'approved' ? { driver: driver.full_name, driver_id: driver.id } : { driver: driver.full_name, driver_id: driver.id, reason },
      });
    }
  } catch (err) {
    console.error('[review] could not email the renter about a driver decision', decision, err instanceof Error ? err.message.slice(0, 80) : 'error');
  }
  refresh(driver.id);

  if (decision === 'correction_requested') {
    return { ok: ['Pembetulan diminta. Penyewa telah dimaklumkan melalui emel.', 'Correction requested. The renter has been emailed.'] };
  }

  const results: EnsureResult[] = [];
  for (const booking of await upcomingBookingsOfDriver(driver.id)) {
    results.push(await ensureAgreementCurrent(booking.id, actor));
    revalidatePath(`/admin/bookings/${booking.id}`);
  }
  if (results.includes('no_template')) return { warn: NO_TEMPLATE };
  const created = results.filter((r) => r === 'created').length;
  return created > 0
    ? { ok: [`Diluluskan. ${created} perjanjian dijana dan penyewa diminta menandatangani.`, `Approved. ${created} agreement(s) generated and the renter asked to sign.`] }
    : { ok: ['Pemandu diluluskan.', 'Driver approved.'] };
}

/**
 * Waives the international driving permit of a driver whose licence is from outside ASEAN, with a reason kept on the
 * driver and in the audit log (never an ID number). The form carries the driver's updated_at as seen on the page, so a
 * licence country changed by the renter after the page was opened is never waived unseen. The driver's status does
 * not change: the waiver only stops the permit being asked for.
 */
export async function waivePermitAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const driverId = Uuid.safeParse(form.get('driver_id'));
  const reason = str(form, 'reason').slice(0, 2000);
  const seen = str(form, 'seen');
  if (!driverId.success || !seen) return { error: INVALID_INPUT, values };
  if (reason.length < 5) return { error: ['Tulis sebab permit diketepikan.', 'Write why the permit is waived.'], values };

  const db = createServiceClient();
  const { data: driver } = await db.from('drivers').select('id, status, updated_at, licence_country, permit_waived_at').eq('id', driverId.data).maybeSingle();
  if (!driver) return { error: INVALID_INPUT, values };
  if (new Date(driver.updated_at).getTime() !== new Date(seen).getTime()) return { error: CHANGED, values };
  if (!permitRequired(driver.licence_country)) {
    return { error: ['Lesen pemandu ini tidak memerlukan permit memandu antarabangsa.', "This driver's licence does not need an international driving permit."], values };
  }
  if (driver.permit_waived_at) return { warn: ['Permit sudah diketepikan.', 'The permit was already waived.'] };

  const now = new Date().toISOString();
  const { data: updated, error } = await db
    .from('drivers')
    .update({ permit_waived_at: now, permit_waived_by: actor.id, permit_waived_reason: reason, updated_at: now })
    .eq('id', driver.id)
    // Nothing may have changed since it was read (a save or an upload moves updated_at).
    .eq('updated_at', driver.updated_at)
    .is('permit_waived_at', null)
    .select('id');
  if (error) return { error: GENERIC_ERROR, values };
  if (!updated?.length) return { error: CHANGED, values };

  await audit({ actor, action: 'driver.permit_waived', entityType: 'driver', entityId: driver.id, metadata: { reason } });
  refresh(driver.id);
  return { ok: ['Permit memandu antarabangsa diketepikan.', 'International driving permit waived.'] };
}

/** Authorised deletion of a driver's identity documents (the driver goes back to draft). */
export async function deleteDriverDocumentsAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const driverId = Uuid.safeParse(form.get('driver_id'));
  if (!driverId.success) return { error: INVALID_INPUT };
  const count = await deleteDriverDocuments(driverId.data, actor, 'admin_request');
  refresh(driverId.data);
  return { ok: [`${count} dokumen dipadam secara kekal.`, `${count} document(s) permanently deleted.`] };
}
