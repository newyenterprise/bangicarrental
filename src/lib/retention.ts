import 'server-only';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { BUCKETS, removeObjects } from './storage';
import { createServiceClient } from './supabase/server';
import { klDateKey } from './time';

/**
 * Deletes a driver's identity and licence documents from storage, marks the rows
 * deleted and puts the driver back to draft: without documents the driver can no
 * longer count as checked. Returns how many documents were deleted.
 */
export async function deleteDriverDocuments(driverId: string, actor: SessionUser | null, reason: string): Promise<number> {
  const db = createServiceClient();
  const { data: docs } = await db.from('documents').select('id, storage_path').eq('driver_id', driverId).neq('status', 'deleted');
  const now = new Date().toISOString();
  await db.from('drivers').update({ status: 'draft', updated_at: now }).eq('id', driverId).neq('status', 'draft');
  if (!docs?.length) return 0;
  await removeObjects(BUCKETS.documents, docs.map((d) => d.storage_path));
  await db.from('documents').update({ status: 'deleted', deleted_at: now }).in('id', docs.map((d) => d.id));
  await audit({ actor, action: 'documents.deleted', entityType: 'driver', entityId: driverId, metadata: { count: docs.length, reason } });
  return docs.length;
}

export type RetentionDriver = {
  id: string;
  owner_id: string | null;
  licence_expiry: string | null;
  created_at: string;
};
export type RetentionLink = { driver_id: string; ends_at: string; rental_status: string };

/**
 * Why a driver's documents should be removed now, or null to keep them.
 * - Never while the driver is on a rental in progress.
 * - The licence has expired.
 * - A driver never linked to a booking: once the retention period after it was added has passed.
 * - Otherwise once every booking linked to any driver of the same account (for a driver
 *   with no account, every booking of that driver) ended more than the retention period
 *   ago and none is in progress.
 */
export function retentionReason(
  driver: RetentionDriver,
  links: RetentionLink[],
  ownerLinks: RetentionLink[],
  now: Date,
  retentionDays: number,
): 'licence_expired' | 'retention_period_elapsed' | null {
  if (links.some((l) => l.rental_status === 'picked_up')) return null;
  if (driver.licence_expiry && driver.licence_expiry < klDateKey(now)) return 'licence_expired';
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  if (links.length === 0) return new Date(driver.created_at).getTime() < cutoff ? 'retention_period_elapsed' : null;
  const scope = driver.owner_id ? ownerLinks : links;
  const recent = scope.some((l) => l.rental_status === 'picked_up' || new Date(l.ends_at).getTime() >= cutoff);
  return recent ? null : 'retention_period_elapsed';
}

const PAGE = 1000;
const CHUNK = 100;

/**
 * Removes identity documents that are no longer needed (see retentionReason).
 * Signed agreements are kept as the rental record.
 */
export async function purgeExpiredDocuments(): Promise<{ drivers: number; documents: number }> {
  const db = createServiceClient();
  const { data: settings } = await db.from('app_settings').select('document_retention_days').eq('id', 1).single();
  const days = settings?.document_retention_days ?? 0;
  const result = { drivers: 0, documents: 0 };
  if (days <= 0) return result;
  const now = new Date();

  // Every driver that still has documents.
  const holders = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from('documents').select('driver_id').neq('status', 'deleted').order('id').range(from, from + PAGE - 1);
    if (error) throw new Error('Could not list documents');
    for (const row of data ?? []) holders.add(row.driver_id as string);
    if (!data || data.length < PAGE) break;
  }

  const ids = [...holders];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data: drivers, error } = await db.from('drivers').select('id, owner_id, licence_expiry, created_at').in('id', ids.slice(i, i + CHUNK));
    if (error) throw new Error('Could not load drivers');
    const rows = (drivers ?? []) as RetentionDriver[];

    // The bookings of these drivers and of every other driver of the same accounts.
    const owners = [...new Set(rows.map((d) => d.owner_id).filter((o): o is string => !!o))];
    const { data: siblings } = owners.length ? await db.from('drivers').select('id, owner_id').in('owner_id', owners) : { data: [] };
    const ownerOf = new Map<string, string | null>(rows.map((d) => [d.id, d.owner_id]));
    for (const s of siblings ?? []) ownerOf.set(s.id as string, s.owner_id as string);
    const { data: linkRows, error: linkError } = await db
      .from('booking_drivers')
      .select('driver_id, bookings!inner(ends_at, rental_status)')
      .in('driver_id', [...ownerOf.keys()]);
    if (linkError) throw new Error('Could not load booking links');
    const links: RetentionLink[] = (linkRows ?? []).flatMap((row) => {
      const booking = (Array.isArray(row.bookings) ? row.bookings[0] : row.bookings) as { ends_at: string; rental_status: string } | null;
      return booking ? [{ driver_id: row.driver_id as string, ends_at: booking.ends_at, rental_status: booking.rental_status }] : [];
    });

    for (const driver of rows) {
      const own = links.filter((l) => l.driver_id === driver.id);
      const ownerLinks = driver.owner_id ? links.filter((l) => ownerOf.get(l.driver_id) === driver.owner_id) : own;
      const reason = retentionReason(driver, own, ownerLinks, now, days);
      if (!reason) continue;
      const count = await deleteDriverDocuments(driver.id, null, reason);
      if (count > 0) {
        result.drivers += 1;
        result.documents += count;
      }
    }
  }
  return result;
}
