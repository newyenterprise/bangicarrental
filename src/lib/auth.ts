import 'server-only';
import { cache } from 'react';
import { redirect } from 'next/navigation';
import { createServiceClient, createUserClient } from './supabase/server';

export type SessionUser = { id: string; email: string; role: 'renter' | 'admin' };

/**
 * The signed-in user, verified with the Supabase auth server (not just read
 * from the cookie). The role comes from the database, never from the client.
 */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const supabase = await createUserClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user?.email) return null;
  const { data: profile } = await createServiceClient()
    .from('profiles')
    .select('role')
    .eq('id', data.user.id)
    .maybeSingle();
  return { id: data.user.id, email: data.user.email.toLowerCase(), role: profile?.role === 'admin' ? 'admin' : 'renter' };
});

export async function requireUser(next = '/bookings'): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(next)}`);
  return user;
}

export async function requireAdmin(next = '/admin'): Promise<SessionUser> {
  const user = await requireUser(next);
  if (user.role !== 'admin') redirect('/bookings');
  return user;
}

/** For server actions and route handlers: throws instead of redirecting. */
export async function assertAdmin(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user || user.role !== 'admin') throw new Error('FORBIDDEN');
  return user;
}

/**
 * Attaches paid bookings made with this (now verified) email address to the
 * account. Control of the email was proven by the one-time code, which is the
 * only way a private booking becomes visible.
 */
export async function claimBookings(user: SessionUser): Promise<void> {
  const db = createServiceClient();
  const { data: claimed } = await db
    .from('bookings')
    .update({ renter_id: user.id })
    .is('renter_id', null)
    .eq('customer_email', user.email)
    .select('id, created_at');
  if (!claimed?.length) return;

  // The drivers of those bookings had no account yet; they now belong to this one.
  const { data: links } = await db
    .from('booking_drivers')
    .select('booking_id, driver_id, is_primary')
    .in('booking_id', claimed.map((b) => b.id));
  const driverIds = [...new Set((links ?? []).map((l) => l.driver_id as string))];
  if (driverIds.length === 0) return;
  await db.from('drivers').update({ owner_id: user.id }).is('owner_id', null).in('id', driverIds);

  // An account with no driver of its own takes the main driver of its most recent
  // claimed booking, so the next paid booking reuses that driver instead of adding another.
  // Each claimed booking is tried in turn: a main driver that could not be claimed (it
  // belongs to another account) is passed over for the next booking's.
  const { data: self } = await db.from('drivers').select('id').eq('owner_id', user.id).eq('is_self', true).maybeSingle();
  if (self) return;
  const latest = [...claimed].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  for (const booking of latest) {
    const primary = (links ?? []).find((l) => l.booking_id === booking.id && l.is_primary);
    if (!primary) continue;
    // owner_id is checked again so only a driver that now belongs to this account is marked.
    const { data: marked } = await db.from('drivers').update({ is_self: true }).eq('id', primary.driver_id).eq('owner_id', user.id).select('id');
    if (marked?.length) break;
  }
}

/** Only allow same-site relative redirects. */
export function safeNext(next: string | null | undefined, fallback = '/bookings'): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return fallback;
  return next;
}
