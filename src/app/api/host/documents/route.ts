import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getSessionUser } from '@/lib/auth';
import { APPLICANT_DOCUMENTS, getOrCreateApplicantHost } from '@/lib/host/applications';
import { notifyListingSubmitted, resolveCarActor, revalidateCar, touchVehicle } from '@/lib/host/listings';
import { hostCanEditListing, statusAfterHostChange } from '@/lib/host/rules';
import { BUCKETS, MAX_UPLOAD_BYTES, removeObjects, sniffFile, uploadPrivate } from '@/lib/storage';
import { createServiceClient } from '@/lib/supabase/server';
import type { Host, Vehicle, VehicleModel } from '@/lib/types';

export const dynamic = 'force-dynamic';

const fail = (error: 'errFileType' | 'errFileSize' | 'errUpload', status: number) =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

const APPLICANT_KINDS: readonly string[] = APPLICANT_DOCUMENTS;
const VEHICLE_KINDS: readonly string[] = ['grant', 'road_tax', 'insurance'];

/**
 * Host paperwork: the applicant's MyKad and proof of address, and the papers of a car, uploaded by the
 * approved host who owns it or by any admin. When the host replaces or adds a paper of a listed or paused car,
 * the car goes back to review first. The file is checked here (size and real file signature)
 * and stored privately by the server. A new upload replaces the previous active one of the same
 * kind and car. Nothing about the file contents or name is logged.
 */
export async function POST(request: Request) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_UPLOAD_BYTES + 64 * 1024) return fail('errFileSize', 413);

  const user = await getSessionUser();
  if (!user) return fail('errUpload', 401);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('errUpload', 400);
  }
  const kind = String(form.get('kind') ?? '');
  const file = form.get('file');
  const vehicleId = String(form.get('vehicle_id') ?? '');
  const forVehicle = VEHICLE_KINDS.includes(kind);
  if ((!forVehicle && !APPLICANT_KINDS.includes(kind)) || !(file instanceof File)) return fail('errUpload', 400);
  if (forVehicle !== (vehicleId !== '')) return fail('errUpload', 400);

  let host: Host | null;
  let ownVehicleId: string | null = null;
  let vehicle: Vehicle | null = null;
  let byHost = false;
  if (forVehicle) {
    // Car papers: an approved host and a car that is theirs, or any admin.
    const ctx = await resolveCarActor(vehicleId);
    if (!ctx) return fail('errUpload', 404);
    if (ctx.role === 'host' && !hostCanEditListing(ctx.vehicle.listing_status)) return fail('errUpload', 409);
    host = ctx.host;
    vehicle = ctx.vehicle;
    ownVehicleId = ctx.vehicle.id;
    byHost = ctx.role === 'host';
  } else {
    // Application papers: only while the application can still be changed.
    host = await getOrCreateApplicantHost(user);
    if (!host || (host.status !== 'applied' && host.status !== 'rejected')) return fail('errUpload', 409);
  }

  if (file.size === 0) return fail('errFileType', 415);
  if (file.size > MAX_UPLOAD_BYTES) return fail('errFileSize', 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffFile(bytes);
  if (!type) return fail('errFileType', 415);

  const db = createServiceClient();
  // A host's new paper for a listed or paused car is something no admin has seen. The car goes back to review
  // first, so if this request fails afterwards the car is simply in review; it is never public or resumable
  // with an unseen paper. An admin's upload changes no status.
  let sentBack = false;
  if (vehicle && byHost) {
    const next = statusAfterHostChange(vehicle.listing_status, true);
    if (next !== vehicle.listing_status) {
      const now = new Date().toISOString();
      const { data: moved, error: moveError } = await db
        .from('vehicles')
        .update({ listing_status: next, active: false, review_note: null, updated_at: now })
        .eq('id', vehicle.id)
        .eq('listing_status', vehicle.listing_status)
        .select('id');
      if (moveError) return fail('errUpload', 500);
      // The status changed under us (an admin decided meanwhile): nothing is stored.
      if (!moved?.length) return fail('errUpload', 409);
      sentBack = true;
      const { data: model } = await db.from('vehicle_models').select('*').eq('id', vehicle.model_id).maybeSingle();
      if (model) await notifyListingSubmitted(vehicle, model as VehicleModel, host, now);
      revalidateCar(vehicle.id);
    }
  }

  const path = `${host.id}/${kind}-${randomUUID()}.${type.ext}`;
  try {
    await uploadPrivate(BUCKETS.hostDocuments, path, bytes, type.mime);
  } catch {
    return fail('errUpload', 502);
  }

  let previousQuery = db.from('host_documents').select('id, storage_path').eq('host_id', host.id).eq('kind', kind).eq('status', 'active');
  previousQuery = ownVehicleId ? previousQuery.eq('vehicle_id', ownVehicleId) : previousQuery.is('vehicle_id', null);
  const { data: previous, error: previousError } = await previousQuery;
  if (previousError) {
    await removeObjects(BUCKETS.hostDocuments, [path]);
    return fail('errUpload', 500);
  }
  // An application paper changes what the admin decides on. updated_at moves forward before the new row exists, so a
  // decision page opened before this upload can no longer approve it; it moves again afterwards (below) for a page
  // opened in between. Only while the application can still be changed: one decided meanwhile stores nothing.
  if (!forVehicle) {
    const { data: touched, error: touchError } = await db
      .from('hosts')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', host.id)
      .in('status', ['applied', 'rejected'])
      .select('id');
    if (touchError || !touched?.length) {
      await removeObjects(BUCKETS.hostDocuments, [path]);
      return fail('errUpload', touchError ? 500 : 409);
    }
  }
  const { data: created, error } = await db
    .from('host_documents')
    .insert({ host_id: host.id, vehicle_id: ownVehicleId, kind, storage_path: path, mime_type: type.mime, size_bytes: bytes.length, uploaded_by: user.id })
    .select('id, kind')
    .single();
  if (error || !created) {
    await removeObjects(BUCKETS.hostDocuments, [path]);
    return fail('errUpload', 500);
  }
  if (previous?.length) {
    const { error: supersedeError } = await db
      .from('host_documents')
      .update({ status: 'superseded', deleted_at: new Date().toISOString() })
      .in('id', previous.map((p) => p.id));
    if (supersedeError) {
      // The previous paper is still the active one: take the new one back, so there is never two of a kind.
      await db.from('host_documents').delete().eq('id', created.id);
      await removeObjects(BUCKETS.hostDocuments, [path]);
      return fail('errUpload', 500);
    }
    await removeObjects(BUCKETS.hostDocuments, previous.map((p) => p.storage_path));
  }
  // New papers mean what the admin may be looking at has changed: a decision page opened earlier can no longer be applied.
  if (!forVehicle) await db.from('hosts').update({ updated_at: new Date().toISOString() }).eq('id', host.id);

  // The car's page changed too: a decision page opened earlier can no longer be applied.
  if (vehicle) await touchVehicle(vehicle.id);

  await audit({
    actor: user,
    action: 'host_document.uploaded',
    entityType: 'host_document',
    entityId: created.id,
    metadata: { kind, host_id: host.id, ...(ownVehicleId ? { vehicle_id: ownVehicleId } : {}), size_bytes: bytes.length, mime_type: type.mime, ...(sentBack ? { sent_back_for_review: true } : {}) },
  });
  return NextResponse.json({ ok: true, document: created }, { headers: { 'Cache-Control': 'no-store' } });
}
