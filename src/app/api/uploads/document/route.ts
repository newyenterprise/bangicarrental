import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { driverEditable, driverOnActiveRental, getOwnedDriver } from '@/lib/drivers';
import { BUCKETS, MAX_UPLOAD_BYTES, removeObjects, sniffFile, uploadPrivate } from '@/lib/storage';
import { createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const fail = (error: 'errFileType' | 'errFileSize' | 'errUpload', status: number) =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * Identity / licence / international driving permit upload for a driver on the renter's own account. The permit is
 * stored as a licence document of variant 'permit'. The file is checked
 * here (size and real file signature) and stored privately by the server;
 * the browser never talks to storage. Nothing about the file contents or
 * name is logged.
 */
export async function POST(request: Request) {
  // Cheap early rejection before reading the body (multipart overhead allowed for).
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_UPLOAD_BYTES + 64 * 1024) return fail('errFileSize', 413);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('errUpload', 400);
  }
  const slot = form.get('kind');
  const file = form.get('file');
  if ((slot !== 'identity' && slot !== 'licence' && slot !== 'permit') || !(file instanceof File)) return fail('errUpload', 400);
  const kind = slot === 'permit' ? 'licence' : slot;
  const variant = slot === 'permit' ? 'permit' : 'main';

  const owned = await getOwnedDriver(String(form.get('driver_id') ?? ''));
  if (!owned) return fail('errUpload', 404);
  const { user, driver } = owned;
  if (!driverEditable(driver, await driverOnActiveRental(driver.id))) return fail('errUpload', 409);

  if (file.size === 0) return fail('errFileType', 415);
  if (file.size > MAX_UPLOAD_BYTES) return fail('errFileSize', 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffFile(bytes);
  if (!type) return fail('errFileType', 415);

  const path = `${driver.owner_id}/${driver.id}/${slot}-${randomUUID()}.${type.ext}`;
  const db = createServiceClient();

  // A new document means what was checked has changed: an approval or a pending review is withdrawn, exactly as when
  // the details are saved, before the new file is stored, so an admin never approves a file they have not seen.
  // updated_at moves either way, so a review page opened before this upload can no longer approve the driver.
  const { data: withdrawn, error: withdrawError } = await db
    .from('drivers')
    .update({ status: 'draft', updated_at: new Date().toISOString() })
    .eq('id', driver.id)
    .in('status', ['approved', 'submitted'])
    .select('id');
  if (withdrawError) return fail('errUpload', 500);
  if (withdrawn?.length) {
    await audit({ actor: user, action: driver.status === 'approved' ? 'driver.approval_withdrawn' : 'driver.submission_withdrawn', entityType: 'driver', entityId: driver.id });
  } else {
    const { error: touchError } = await db.from('drivers').update({ updated_at: new Date().toISOString() }).eq('id', driver.id);
    if (touchError) return fail('errUpload', 500);
  }

  try {
    await uploadPrivate(BUCKETS.documents, path, bytes, type.mime);
  } catch {
    return fail('errUpload', 502);
  }

  // A new file replaces the one in the same slot only: a permit never replaces the licence, nor the licence the permit.
  const { data: previous } = await db
    .from('documents')
    .select('id, storage_path')
    .eq('driver_id', driver.id)
    .eq('kind', kind)
    .eq('variant', variant)
    .eq('status', 'active');
  const { data: created, error } = await db
    .from('documents')
    .insert({ driver_id: driver.id, kind, variant, storage_path: path, mime_type: type.mime, size_bytes: bytes.length, uploaded_by: user.id })
    .select('id, kind, variant')
    .single();
  if (error || !created) {
    await removeObjects(BUCKETS.documents, [path]);
    return fail('errUpload', 500);
  }
  if (previous?.length) {
    await db.from('documents').update({ status: 'superseded', deleted_at: new Date().toISOString() }).in('id', previous.map((p) => p.id));
    await removeObjects(BUCKETS.documents, previous.map((p) => p.storage_path));
  }

  // updated_at moves again now the new file is in place: a review page opened while it was being stored shows the old
  // file, so it can no longer approve the driver either.
  await db.from('drivers').update({ updated_at: new Date().toISOString() }).eq('id', driver.id);

  await audit({ actor: user, action: 'document.uploaded', entityType: 'document', entityId: created.id, metadata: { kind, variant, size_bytes: bytes.length, mime_type: type.mime } });
  return NextResponse.json({ ok: true, document: created }, { headers: { 'Cache-Control': 'no-store' } });
}
