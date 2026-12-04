import 'server-only';
import type { SessionUser } from '../auth';
import { createServiceClient } from '../supabase/server';
import type { Host, HostStatus } from '../types';

/** The two documents an applicant must upload before the application can be sent. */
export const APPLICANT_DOCUMENTS = ['mykad', 'address_proof'] as const;

/** An application is "submitted" once the applicant has accepted the terms. Until then the row only holds uploads. */
export const isSubmitted = (host: Pick<Host, 'terms_accepted_at'>): boolean => host.terms_accepted_at !== null;

/**
 * When and which host terms an application records as accepted. An application still waiting for a decision keeps
 * the time it was first sent, so editing it does not move it to the back of the admin's queue; it records the new
 * time only when the terms changed since (the applicant has just accepted the new ones). A new or rejected application
 * is sent now.
 */
export function acceptedTerms(
  host: Pick<Host, 'status' | 'terms_accepted_at' | 'terms_version'>,
  currentVersion: number,
  now: string,
): { terms_version: number; terms_accepted_at: string } {
  if (host.status === 'applied' && host.terms_accepted_at !== null && host.terms_version === currentVersion) {
    return { terms_version: currentVersion, terms_accepted_at: host.terms_accepted_at };
  }
  return { terms_version: currentVersion, terms_accepted_at: now };
}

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

export type HostDecision = 'approved' | 'rejected' | 'suspended';

/** The statuses each decision can be made from. */
const DECIDABLE_FROM: Record<HostDecision, readonly HostStatus[]> = {
  approved: ['applied', 'suspended'],
  rejected: ['applied'],
  suspended: ['approved'],
};

/** Own keys only, so a value like "constructor" from a forged form is not a decision. */
export const isHostDecision = (value: string): value is HostDecision => Object.hasOwn(DECIDABLE_FROM, value);

/** Whether a host in status `from` may be given this decision. False for anything that is not a decision. */
export function canDecideHost(from: HostStatus, decision: string): boolean {
  return isHostDecision(decision) && DECIDABLE_FROM[decision].includes(from);
}

/** Shown when an admin opens or tries to decide their own host application: [Malay, English]. */
export const OWN_APPLICATION_MESSAGE: [string, string] = [
  'Anda tidak boleh memutuskan permohonan anda sendiri. Minta admin lain.',
  'You cannot decide your own application. Ask another admin.',
];
