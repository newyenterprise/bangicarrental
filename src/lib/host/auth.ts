import 'server-only';
import { cache } from 'react';
import { redirect } from 'next/navigation';
import { getSessionUser, type SessionUser } from '../auth';
import { UUID } from '../renter/data';
import { createServiceClient } from '../supabase/server';
import type { Host, Vehicle } from '../types';

export type HostSession = { user: SessionUser; host: Host };

/**
 * The signed-in user and their host record, whatever its status (applied,
 * rejected, suspended too). Null when not signed in or never applied. The row
 * is found by the verified session user id; the service client is used only
 * for that lookup.
 */
export const getHost = cache(async (): Promise<HostSession | null> => {
  const user = await getSessionUser();
  if (!user) return null;
  const { data } = await createServiceClient().from('hosts').select('*').eq('user_id', user.id).maybeSingle();
  if (!data) return null;
  return { user, host: data as Host };
});

/** For host pages: sign in first, then apply; only an approved host gets through. */
export async function requireHost(next = '/host'): Promise<HostSession> {
  const session = await getHost();
  if (!session) {
    const user = await getSessionUser();
    if (!user) redirect(`/sign-in?next=${encodeURIComponent(next)}`);
    redirect('/host/apply');
  }
  if (session.host.status !== 'approved') redirect('/host/apply');
  return session;
}

/** For server actions and route handlers: throws instead of redirecting. */
export async function assertHost(): Promise<HostSession> {
  const session = await getHost();
  if (!session || session.host.status !== 'approved') throw new Error('FORBIDDEN');
  return session;
}

/** An approved host and one of their own vehicles. Throws FORBIDDEN for anyone else's car. */
export async function assertHostVehicle(vehicleId: string): Promise<HostSession & { vehicle: Vehicle }> {
  const session = await assertHost();
  if (!UUID.test(vehicleId)) throw new Error('FORBIDDEN');
  const { data } = await createServiceClient()
    .from('vehicles')
    .select('*')
    .eq('id', vehicleId)
    .eq('host_id', session.host.id)
    .maybeSingle();
  if (!data) throw new Error('FORBIDDEN');
  return { ...session, vehicle: data as Vehicle };
}
