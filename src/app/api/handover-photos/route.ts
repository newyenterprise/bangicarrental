import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getSessionUser } from '@/lib/auth';
import { resolveHandoverActor } from '@/lib/handover';
import { UUID } from '@/lib/renter/data';
import { BUCKETS, MAX_UPLOAD_BYTES, removeObjects, sniffFile, uploadPrivate } from '@/lib/storage';
import { createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * A pickup or return condition photo, for an admin or the approved host whose car the booking is for. Images
 * only, read from the file's first bytes. Photos can be added before and after the handover is confirmed. They
 * go to the private handover-photos bucket under the booking and handover ids.
 */
export async function POST(request: Request) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_UPLOAD_BYTES + 64 * 1024) return fail('size', 413);
  // Who is asking is checked before the upload body is read.
  if (!(await getSessionUser())) return fail('forbidden', 401);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('invalid', 400);
  }
  const handoverId = String(form.get('handover_id') ?? '');
  const file = form.get('file');
  if (!UUID.test(handoverId) || !(file instanceof File)) return fail('invalid', 400);

  const db = createServiceClient();
  const { data: handover } = await db.from('handovers').select('id, booking_id, kind').eq('id', handoverId).maybeSingle();
  const actor = handover ? await resolveHandoverActor(handover.booking_id) : null;
  // Not theirs and not a handover at all look the same.
  if (!handover || !actor) return fail('invalid', 404);

  if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) return fail('size', 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffFile(bytes, false);
  if (!type) return fail('type', 415);

  const path = `${handover.booking_id}/${handover.id}/${randomUUID()}.${type.ext}`;
  try {
    await uploadPrivate(BUCKETS.handover, path, bytes, type.mime);
  } catch {
    return fail('failed', 502);
  }
  const { data: photo, error } = await db
    .from('handover_photos')
    .insert({ handover_id: handover.id, booking_id: handover.booking_id, storage_path: path, uploaded_by: actor.user.id })
    .select('id')
    .single();
  if (error || !photo) {
    await removeObjects(BUCKETS.handover, [path]);
    return fail('failed', 500);
  }

  await audit({
    actor: actor.user,
    action: 'handover.photo_added',
    bookingId: handover.booking_id,
    entityType: 'handover_photo',
    entityId: photo.id,
    metadata: { kind: handover.kind, by: actor.role },
  });
  return NextResponse.json({ id: photo.id }, { headers: { 'Cache-Control': 'no-store' } });
}
