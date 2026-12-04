import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getSessionUser } from '@/lib/auth';
import { getCarPhotos, notifyListingChanged, resolveCarActor, revalidateCar, touchVehicle } from '@/lib/host/listings';
import { stripImageMetadata } from '@/lib/image-metadata';
import { MAX_LISTING_PHOTOS, MAX_LISTING_PHOTO_BYTES, hostCanEditListing } from '@/lib/host/rules';
import { BUCKETS, removeObjects, sniffFile } from '@/lib/storage';
import { createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

type ErrorKey = 'errFileType' | 'errFileSize' | 'errUpload' | 'errPhotoLimit';

const fail = (error: ErrorKey, status: number) => NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * A photo of a car, for its host or for any admin. Images only (JPEG, PNG or WebP), at most 5 MB each and
 * at most 10 per car. The photo goes to the public listing-photos bucket under the car's id and a random name,
 * so the path says nothing about the host. The file type is read from its first bytes, not from its name.
 * The photo's metadata (Exif with GPS coordinates, XMP, IPTC, text) is removed before it is stored, so a
 * published photo cannot reveal where it was taken; a file that cannot be read that far is refused.
 */
export async function POST(request: Request) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_LISTING_PHOTO_BYTES + 64 * 1024) return fail('errFileSize', 413);

  // Who is asking is checked before the upload body is read.
  if (!(await getSessionUser())) return fail('errUpload', 401);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('errUpload', 400);
  }
  const file = form.get('file');
  const ctx = await resolveCarActor(String(form.get('vehicle_id') ?? ''));
  // Not signed in, not their car and not a car at all look the same.
  if (!ctx) return fail('errUpload', 404);
  if (!(file instanceof File)) return fail('errUpload', 400);
  const { vehicle, host, user, role } = ctx;
  if (role === 'host' && !hostCanEditListing(vehicle.listing_status)) return fail('errUpload', 409);

  if (file.size === 0) return fail('errFileType', 415);
  if (file.size > MAX_LISTING_PHOTO_BYTES) return fail('errFileSize', 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffFile(bytes, false);
  // The public bucket only takes web image formats.
  if (!type || type.mime === 'image/heic') return fail('errFileType', 415);
  let clean: Uint8Array;
  try {
    clean = stripImageMetadata(bytes, type.mime);
  } catch {
    return fail('errFileType', 415);
  }

  const existing = await getCarPhotos(vehicle.id);
  if (existing.length >= MAX_LISTING_PHOTOS) return fail('errPhotoLimit', 409);

  const db = createServiceClient();
  const path = `${vehicle.id}/${randomUUID()}.${type.ext}`;
  // A short cache lifetime, so a photo the host removes stops being served soon after.
  const { error: uploadError } = await db.storage.from(BUCKETS.listingPhotos).upload(path, clean, { contentType: type.mime, upsert: false, cacheControl: '3600' });
  if (uploadError) return fail('errUpload', 502);

  const sortOrder = existing.length ? Math.max(...existing.map((p) => p.sort_order)) + 1 : 0;
  const { data: created, error } = await db
    .from('vehicle_photos')
    .insert({ vehicle_id: vehicle.id, storage_path: path, sort_order: sortOrder })
    .select('id')
    .single();
  if (error || !created) {
    await removeObjects(BUCKETS.listingPhotos, [path]);
    return fail('errUpload', 500);
  }
  // Two uploads at once could both pass the count above; the later one gives way.
  if ((await getCarPhotos(vehicle.id)).length > MAX_LISTING_PHOTOS) {
    await db.from('vehicle_photos').delete().eq('id', created.id);
    await removeObjects(BUCKETS.listingPhotos, [path]);
    return fail('errPhotoLimit', 409);
  }
  await touchVehicle(vehicle.id);
  await audit({
    actor: user,
    action: 'vehicle_photo.added',
    entityType: 'vehicle',
    entityId: vehicle.id,
    metadata: { photo_id: created.id, size_bytes: clean.length, mime_type: type.mime, by: role },
  });
  // A new photo on an approved car is shown without a review: the admin is told.
  await notifyListingChanged({ vehicle, host, by: role, changes: ['photos'] });
  revalidateCar(vehicle.id);
  return NextResponse.json({ ok: true, photo: { id: created.id } }, { headers: { 'Cache-Control': 'no-store' } });
}
