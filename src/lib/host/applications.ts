import 'server-only';
import type { SessionUser } from '../auth';
import { createServiceClient } from '../supabase/server';
import type { Host } from '../types';

/** The two documents an applicant must upload before the application can be sent. */
export const APPLICANT_DOCUMENTS = ['mykad', 'address_proof'] as const;

/** An application is "submitted" once the applicant has accepted the terms. Until then the row only holds uploads. */
export const isSubmitted = (host: Pick<Host, 'terms_accepted_at'>): boolean => host.terms_accepted_at !== null;

/** The user's host row in any status, read fresh (not cached for the request). Null when they never applied. */
export async function findHostByUser(userId: string): Promise<Host | null> {
  const { data } = await createServiceClient().from('hosts').select('*').eq('user_id', userId).maybeSingle();
  return (data as Host | null) ?? null;
}

/**
 * The signed-in user's host row, created (status 'applied', empty fields, not submitted)
 * when they have none, so an upload has something to attach to. Safe to call twice at once.
 */
export async function getOrCreateApplicantHost(user: SessionUser): Promise<Host | null> {
  const db = createServiceClient();
  const existing = await findHostByUser(user.id);
  if (existing) return existing;
  const { data, error } = await db.from('hosts').insert({ user_id: user.id, is_business: false, status: 'applied' }).select('*').single();
  if (data) return data as Host;
  // A second request created it first (unique user_id).
  return error?.code === '23505' ? findHostByUser(user.id) : null;
}

/** Which of the applicant's required documents are currently active. */
export async function activeApplicantDocuments(hostId: string): Promise<Map<string, string>> {
  const { data } = await createServiceClient()
    .from('host_documents')
    .select('id, kind')
    .eq('host_id', hostId)
    .is('vehicle_id', null)
    .eq('status', 'active')
    .in('kind', [...APPLICANT_DOCUMENTS]);
  return new Map((data ?? []).map((row) => [row.kind as string, row.id as string]));
}
