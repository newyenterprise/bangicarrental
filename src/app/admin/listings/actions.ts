'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { GENERIC_ERROR, INVALID_INPUT, echo, str, type FormState } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { ownerContact } from '@/lib/drivers';
import { enqueueEmail } from '@/lib/email/outbox';
import {
  CHANGED,
  FORBIDDEN,
  OWN_LISTING_MESSAGE,
  blockerMessages,
  carName,
  getCarBlockers,
  revalidateCar,
  saveCar,
} from '@/lib/host/listings';
import { canDecideListing, hasBlockers, isListingDecision } from '@/lib/host/rules';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import type { Host, Vehicle, VehicleModel } from '@/lib/types';

const Uuid = z.string().uuid();

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

/**
 * List, reject or suspend a car. A note is required unless listing; the host sees it on the car's page and, for a
 * rejection or a suspension, in their email. The form carries the car's updated_at as seen on the page, so a car changed after the page
 * was opened (a save, a photo, a paper) is never approved unseen. Listing is refused while anything is missing or out of
 * limits. An admin cannot decide a car of their own host account. The audit entry records the decision and the previous
 * status, never the note or any document.
 */
export async function decideListingAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const vehicleId = Uuid.safeParse(form.get('vehicle_id'));
  const decision = str(form, 'decision');
  const note = str(form, 'note').slice(0, 2000);
  const seen = str(form, 'seen');
  if (!vehicleId.success || !seen || !isListingDecision(decision)) return { error: INVALID_INPUT, values };
  if (decision !== 'listed' && note.length < 5) {
    return { error: ['Tulis sebabnya. Hos akan nampak mesej ini.', 'Write the reason. The host will see this message.'], values };
  }

  const db = createServiceClient();
  const { data: vehicleRow } = await db.from('vehicles').select('*').eq('id', vehicleId.data).maybeSingle();
  const vehicle = vehicleRow as Vehicle | null;
  if (!vehicle) return { error: INVALID_INPUT, values };
  const [{ data: hostRow }, { data: modelRow }] = await Promise.all([
    db.from('hosts').select('*').eq('id', vehicle.host_id).maybeSingle(),
    db.from('vehicle_models').select('*').eq('id', vehicle.model_id).maybeSingle(),
  ]);
  const host = hostRow as Host | null;
  const model = modelRow as VehicleModel | null;
  if (!host || !model) return { error: GENERIC_ERROR, values };
  if (host.user_id === actor.id) return { error: OWN_LISTING_MESSAGE, values };
  if (vehicle.listing_status === decision) return { warn: ['Keputusan ini sudah direkodkan.', 'This decision was already recorded.'] };
  if (!canDecideListing(vehicle.listing_status, decision)) {
    return { error: ['Keputusan ini tidak boleh dibuat untuk status semasa kereta.', 'This decision cannot be made for the car’s current status.'], values };
  }
  if (new Date(vehicle.updated_at).getTime() !== new Date(seen).getTime()) return { error: CHANGED, values };

  if (decision === 'listed') {
    if (host.status !== 'approved') {
      return { error: ['Hos belum diluluskan, jadi kereta ini tidak boleh disenaraikan.', 'The host is not approved, so this car cannot be listed.'], values };
    }
    const [blockers, settings] = await Promise.all([getCarBlockers(vehicle, model, host), getSettings()]);
    if (hasBlockers(blockers)) {
      const messages = blockerMessages(blockers, model, settings.max_vehicle_age_years);
      return {
        error: [`Tidak boleh disenaraikan lagi:\n${messages.map((m) => m[0]).join('\n')}`, `It cannot be listed yet:\n${messages.map((m) => m[1]).join('\n')}`],
        values,
      };
    }
  }

  const decidedAt = new Date().toISOString();
  const { data: updated } = await db
    .from('vehicles')
    .update({
      listing_status: decision,
      // Kept in step for older code that still reads it.
      active: decision === 'listed',
      review_note: decision === 'listed' ? null : note,
      updated_at: decidedAt,
    })
    .eq('id', vehicle.id)
    // Nothing may have changed since it was read (a save, a photo or a paper moves updated_at).
    .eq('listing_status', vehicle.listing_status)
    .eq('updated_at', vehicle.updated_at)
    .select('id');
  if (!updated?.length) return { error: CHANGED, values };
  await audit({ actor, action: `listing.${decision}`, entityType: 'vehicle', entityId: vehicle.id, metadata: { from: vehicle.listing_status, host_id: host.id } });

  // The host is told in their own language (the business has no account). A failed lookup never undoes the decision.
  if (host.user_id) {
    try {
      const contact = await ownerContact(host.user_id);
      if (contact) {
        // The key is named after the template, as for the host decisions (host_approved:…). A suspension carries its reason.
        const template = decision === 'listed' ? 'listing_approved' : decision === 'rejected' ? 'listing_rejected' : 'listing_suspended';
        await enqueueEmail({
          dedupeKey: `${template}:${vehicle.id}:${decidedAt}`,
          to: contact.email,
          locale: contact.locale,
          template,
          data: { name: host.display_name || host.legal_name, car: carName(model, vehicle), note, vehicle_id: vehicle.id },
        });
      }
    } catch {
      console.error('[listing] could not queue the decision email', decision);
    }
  }

  revalidateCar(vehicle.id);
  return {
    ok:
      decision === 'listed'
        ? ['Kereta disenaraikan.', 'Car listed.']
        : decision === 'rejected'
          ? ['Kereta ditolak dan hos dimaklumkan melalui emel.', 'Car rejected and the host emailed.']
          : host.user_id
            ? ['Kereta digantung, tidak lagi dipaparkan, dan hos dimaklumkan melalui emel.', 'Car suspended, no longer shown, and the host emailed.']
            : ['Kereta digantung dan tidak lagi dipaparkan.', 'Car suspended and no longer shown.'],
  };
}

/**
 * Adds a car for the business host (a draft). Cars of community hosts are added by those hosts. After saving,
 * the admin continues on the car's page to upload photos and papers, send it for review and list it.
 */
export async function createBusinessCarAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const { data: business } = await createServiceClient().from('hosts').select('*').eq('is_business', true).maybeSingle();
  if (!business) return { error: GENERIC_ERROR, values: echo(form) };
  const result = await saveCar({ form, actor, mode: 'admin', host: business as Host, existing: null });
  if (result.created && result.id) redirect(`/admin/listings/${result.id}`);
  return result.state;
}

