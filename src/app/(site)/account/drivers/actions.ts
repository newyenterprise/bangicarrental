'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { getSessionUser } from '@/lib/auth';
import { getOwnedBooking } from '@/lib/renter/data';
import { createServiceClient } from '@/lib/supabase/server';

/** Enough for a family; stops an account from filling the table with empty drivers. */
const MAX_ACCOUNT_DRIVERS = 20;

/**
 * Adds an empty driver (not the account holder) to the signed-in account and opens it.
 * When the form names one of the renter's bookings, the driver page links back to it.
 */
export async function createDriver(form?: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user) redirect('/sign-in?next=/account/drivers');
  const back = await getOwnedBooking(String(form?.get('booking') ?? ''));
  const db = createServiceClient();
  const { count } = await db.from('drivers').select('id', { count: 'exact', head: true }).eq('owner_id', user.id);
  if ((count ?? 0) >= MAX_ACCOUNT_DRIVERS) redirect(back ? `/bookings/${back.booking.id}` : '/account/drivers');

  const { data, error } = await db.from('drivers').insert({ owner_id: user.id, is_self: false }).select('id').single();
  if (error || !data) redirect(back ? `/bookings/${back.booking.id}` : '/account/drivers');
  await audit({ actor: user, action: 'driver.created', entityType: 'driver', entityId: data.id });
  revalidatePath('/account/drivers');
  redirect(`/account/drivers/${data.id}${back ? `?booking=${back.booking.id}` : ''}`);
}
