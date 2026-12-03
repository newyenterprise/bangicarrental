import { NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth';
import { resolveHandoverActor } from '@/lib/handover';
import { UUID } from '@/lib/renter/data';
import { BUCKETS, signedUrl } from '@/lib/storage';
import { createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const notFound = () => new NextResponse('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

/**
 * Opens one condition photo for an admin, the host whose car the booking is for, or the renter whose booking
 * it is. Everyone else sees 404, so a photo's existence is not revealed. The response is a redirect to a
 * link that expires after 60 seconds.
 */
export async function GET(_request: Request, { params }: RouteContext<'/api/handover-photos/[id]'>) {
  const { id } = await params;
  const user = await getSessionUser();
  if (!user || !UUID.test(id)) return notFound();

  const db = createServiceClient();
  const { data: photo } = await db.from('handover_photos').select('booking_id, storage_path').eq('id', id).maybeSingle();
  if (!photo) return notFound();

  if (!(await resolveHandoverActor(photo.booking_id))) {
    const { data: booking } = await db.from('bookings').select('renter_id').eq('id', photo.booking_id).maybeSingle();
    if (!booking?.renter_id || booking.renter_id !== user.id) return notFound();
  }

  const url = await signedUrl(BUCKETS.handover, photo.storage_path);
  if (!url) return notFound();
  return NextResponse.redirect(url, { status: 302, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
