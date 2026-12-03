import { notFound, redirect } from 'next/navigation';
import { UUID } from '@/lib/renter/data';

/** Drivers now live on the account; old links (and emails) open the driver there. */
export default async function OldDriverPage({ params }: PageProps<'/bookings/[id]/drivers/[driverId]'>) {
  const { id, driverId } = await params;
  if (!UUID.test(id) || !UUID.test(driverId)) notFound();
  redirect(`/account/drivers/${driverId}?booking=${id}`);
}
