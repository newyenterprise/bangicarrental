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
 * approved host who owns it or by any admin. When the host replaces or adds a paper of a listed car, the
 * car goes back to review. The file is checked here (size and real file signature)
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

  const path = `${host.id}/${kind}-${randomUUID()}.${type.ext}`;
  const db = createServiceClient();
  try {
    await uploadPrivate(BUCKETS.hostDocuments, path, bytes, type.mime);
  } catch {
    return fail('errUpload', 502);
  }

  let previousQuery = db.from('host_documents').select('id, storage_path').eq('host_id', host.id).eq('kind', kind).eq('status', 'active');
  previousQuery = ownVehicleId ? previousQuery.eq('vehicle_id', ownVehicleId) : previousQuery.is('vehicle_id', null);
  const { data: previous } = await previousQuery;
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
    await db.from('host_documents').update({ status: 'superseded', deleted_at: new Date().toISOString() }).in('id', previous.map((p) => p.id));
    await removeObjects(BUCKETS.hostDocuments, previous.map((p) => p.storage_path));
  }
  // New papers mean what the admin may be looking at has changed: a decision page opened earlier can no longer be applied.
  if (!forVehicle) await db.from('hosts').update({ updated_at: new Date().toISOString() }).eq('id', host.id);

  // The same for a car: a decision page opened earlier can no longer be applied. A listed car whose host changed
  // its papers is no longer what the admin approved, so it goes back to review until the admin looks again.
  let sentBack = false;
  if (vehicle) {
    const now = new Date().toISOString();
    const next = byHost ? statusAfterHostChange(vehicle.listing_status, true) : vehicle.listing_status;
    if (next !== vehicle.listing_status) {
      const { data: moved } = await db
        .from('vehicles')
        .update({ listing_status: next, active: false, review_note: null, updated_at: now })
        .eq('id', vehicle.id)
        .eq('listing_status', vehicle.listing_status)
        .select('id');
      sentBack = !!moved?.length;
      if (sentBack) {
        const { data: model } = await db.from('vehicle_models').select('*').eq('id', vehicle.model_id).maybeSingle();
        if (model) await notifyListingSubmitted(vehicle, model as VehicleModel, host, now);
        revalidateCar(vehicle.id);
      }
    }
    if (!sentBack) await touchVehicle(vehicle.id);
  }

  await audit({
    actor: user,
    action: 'host_document.uploaded',
    entityType: 'host_document',
    entityId: created.id,
    metadata: { kind, host_id: host.id, ...(ownVehicleId ? { vehicle_id: ownVehicleId } : {}), size_bytes: bytes.length, mime_type: type.mime, ...(sentBack ? { sent_back_for_review: true } : {}) },
  });
  return NextResponse.json({ ok: true, document: created }, { headers: { 'Cache-Control': 'no-store' } });
}
