'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { INVALID_INPUT, GENERIC_ERROR, echo, str, type FormState } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertHost } from '@/lib/host/auth';
import {
  CHANGED,
  FORBIDDEN,
  SUSPENDED_MESSAGE,
  blockerMessages,
  getCarBlockers,
  getCarPhotos,
  notifyListingChanged,
  notifyListingSubmitted,
  resolveCarActor,
  revalidateCar,
  saveCar,
  touchVehicle,
} from '@/lib/host/listings';
import { MIN_LISTING_PHOTOS, canSubmitListing, canTogglePause, hasBlockers, hostCanEditListing } from '@/lib/host/rules';
import { getSettings } from '@/lib/settings';
import { BUCKETS, removeObjects } from '@/lib/storage';
import { createServiceClient } from '@/lib/supabase/server';
import type { VehicleModel } from '@/lib/types';

const Uuid = z.string().uuid();

async function loadModel(modelId: string): Promise<VehicleModel | null> {
  const { data } = await createServiceClient().from('vehicle_models').select('*').eq('id', modelId).maybeSingle();
  return (data as VehicleModel | null) ?? null;
}

/**
 * Creates a car (draft) or saves one. With a vehicle_id it is a change to that car, by its host or by any admin
 * (an admin's save never sends a listed car back to review); without one it is a new car for the signed-in host.
 * A new car goes on to its own page, where photos and papers can be added.
 */
export async function saveCarAction(_prev: FormState, form: FormData): Promise<FormState> {
  const vehicleId = str(form, 'vehicle_id');
  let result;
  if (vehicleId) {
    const ctx = await resolveCarActor(vehicleId);
    if (!ctx) return { error: FORBIDDEN };
    result = await saveCar({ form, actor: ctx.user, mode: ctx.role, host: ctx.host, existing: ctx.vehicle });
  } else {
    let session;
    try {
      session = await assertHost();
    } catch {
      return { error: FORBIDDEN };
    }
    result = await saveCar({ form, actor: session.user, mode: 'host', host: session.host, existing: null });
  }
  if (result.created && result.id) redirect(`/host/cars/${result.id}`);
  return result.state;
}

/**
 * Sends a new or rejected car for review. Refused while anything is missing (the checklist on the page lists it).
 * The admin is emailed once per submission. Only a draft or rejected car can be sent: a paused car was approved already.
 */
export async function submitCarAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await resolveCarActor(str(form, 'vehicle_id'));
  if (!ctx) return { error: FORBIDDEN };
  const { vehicle, host, user, role } = ctx;
  if (!canSubmitListing(vehicle.listing_status)) {
    return { error: ['Kereta ini tidak boleh dihantar untuk semakan dalam status semasa.', 'This car cannot be sent for review in its current status.'] };
  }
  const model = await loadModel(vehicle.model_id);
  if (!model) return { error: GENERIC_ERROR };
  const [blockers, settings] = await Promise.all([getCarBlockers(vehicle, model, host), getSettings()]);
  if (hasBlockers(blockers)) {
    const messages = blockerMessages(blockers, model, settings.max_vehicle_age_years);
    return { error: [`Belum lengkap:\n${messages.map((m) => m[0]).join('\n')}`, `Not complete yet:\n${messages.map((m) => m[1]).join('\n')}`] };
  }

  const now = new Date().toISOString();
  const { data: updated, error } = await createServiceClient()
    .from('vehicles')
    .update({ listing_status: 'pending_review', active: false, review_note: null, updated_at: now })
    .eq('id', vehicle.id)
    .eq('listing_status', vehicle.listing_status)
    .select('id');
  if (error) return { error: GENERIC_ERROR };
  if (!updated?.length) return { error: CHANGED };
  await audit({ actor: user, action: 'vehicle.submitted', entityType: 'vehicle', entityId: vehicle.id, metadata: { from: vehicle.listing_status, by: role } });
  // An admin sending a car for review on a host's behalf does not need to be told about it.
  if (role === 'host') await notifyListingSubmitted(vehicle, model, host, now);
  revalidateCar(vehicle.id);
  return { ok: ['Dihantar untuk semakan. Kami akan emel keputusan.', 'Sent for review. We will email the decision.'] };
}

/** Switches a car between listed and paused, and nothing else. Resuming checks that the car still qualifies. */
export async function setCarPausedAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await resolveCarActor(str(form, 'vehicle_id'));
  if (!ctx) return { error: FORBIDDEN };
  const { vehicle, host, user, role } = ctx;
  const to = str(form, 'to');
  if (!canTogglePause(vehicle.listing_status, to)) {
    return { error: ['Hanya kereta yang disenaraikan boleh dijeda, dan hanya kereta yang dijeda boleh disambung.', 'Only a listed car can be paused, and only a paused car can be resumed.'] };
  }
  if (to === 'listed') {
    const model = await loadModel(vehicle.model_id);
    if (!model) return { error: GENERIC_ERROR };
    const [blockers, settings] = await Promise.all([getCarBlockers(vehicle, model, host), getSettings()]);
    if (hasBlockers(blockers)) {
      const messages = blockerMessages(blockers, model, settings.max_vehicle_age_years);
      return { error: [`Tidak boleh disambung:\n${messages.map((m) => m[0]).join('\n')}`, `It cannot be resumed:\n${messages.map((m) => m[1]).join('\n')}`] };
    }
  }
  const { data: updated, error } = await createServiceClient()
    .from('vehicles')
    .update({ listing_status: to, active: to === 'listed', updated_at: new Date().toISOString() })
    .eq('id', vehicle.id)
    .eq('listing_status', vehicle.listing_status)
    .select('id');
  if (error) return { error: GENERIC_ERROR };
  if (!updated?.length) return { error: CHANGED };
  await audit({ actor: user, action: to === 'paused' ? 'vehicle.paused' : 'vehicle.resumed', entityType: 'vehicle', entityId: vehicle.id, metadata: { by: role } });
  revalidateCar(vehicle.id);
  return { ok: to === 'paused' ? ['Kereta dijeda dan tidak dipaparkan.', 'Car paused and no longer shown.'] : ['Kereta disambung dan dipaparkan semula.', 'Car resumed and shown again.'] };
}

/** Removes one photo (and its file). A car that is listed or in review keeps at least the minimum number. */
export async function removeCarPhotoAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await resolveCarActor(str(form, 'vehicle_id'));
  if (!ctx) return { error: FORBIDDEN };
  const { vehicle, host, user, role } = ctx;
  if (role === 'host' && !hostCanEditListing(vehicle.listing_status)) return { error: SUSPENDED_MESSAGE };
  const photoId = Uuid.safeParse(form.get('photo_id'));
  if (!photoId.success) return { error: INVALID_INPUT };

  const photos = await getCarPhotos(vehicle.id);
  const photo = photos.find((p) => p.id === photoId.data);
  if (!photo) return { warn: ['Gambar ini sudah dibuang.', 'This photo was already removed.'] };
  if ((vehicle.listing_status === 'listed' || vehicle.listing_status === 'pending_review') && photos.length <= MIN_LISTING_PHOTOS) {
    return { error: [`Kereta yang disenaraikan atau dalam semakan mesti mempunyai sekurang-kurangnya ${MIN_LISTING_PHOTOS} gambar. Muat naik gambar baharu dahulu.`, `A listed car, or one in review, must keep at least ${MIN_LISTING_PHOTOS} photos. Upload a new photo first.`] };
  }
  const { error } = await createServiceClient().from('vehicle_photos').delete().eq('id', photo.id).eq('vehicle_id', vehicle.id);
  if (error) return { error: GENERIC_ERROR };
  await removeObjects(BUCKETS.listingPhotos, [photo.storage_path]);
  await touchVehicle(vehicle.id);
  await audit({ actor: user, action: 'vehicle_photo.removed', entityType: 'vehicle', entityId: vehicle.id, metadata: { photo_id: photo.id, by: role } });
  await notifyListingChanged({ vehicle, host, by: role, changes: ['photos'] });
  revalidateCar(vehicle.id);
  return { ok: ['Gambar dibuang.', 'Photo removed.'] };
}

/** Sets the order of the photos from a comma separated list of all of the car's photo ids. The first one is the cover. */
export async function reorderCarPhotosAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await resolveCarActor(str(form, 'vehicle_id'));
  if (!ctx) return { error: FORBIDDEN };
  const { vehicle, user, role } = ctx;
  if (role === 'host' && !hostCanEditListing(vehicle.listing_status)) return { error: SUSPENDED_MESSAGE };

  const order = str(form, 'order').split(',').filter(Boolean);
  const photos = await getCarPhotos(vehicle.id);
  const known = new Set(photos.map((p) => p.id));
  // The list must be exactly the car's photos, each once; anything else means the page was out of date.
  if (order.length !== photos.length || new Set(order).size !== order.length || order.some((id) => !known.has(id))) {
    return { error: CHANGED, values: echo(form) };
  }
  const db = createServiceClient();
  for (const [index, id] of order.entries()) {
    const { error } = await db.from('vehicle_photos').update({ sort_order: index }).eq('id', id).eq('vehicle_id', vehicle.id);
    if (error) return { error: GENERIC_ERROR };
  }
  await audit({ actor: user, action: 'vehicle_photos.reordered', entityType: 'vehicle', entityId: vehicle.id, metadata: { count: order.length, by: role } });
  revalidateCar(vehicle.id);
  return { ok: ['Susunan gambar disimpan.', 'Photo order saved.'] };
}
