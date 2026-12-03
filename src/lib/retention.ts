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
  const { data: docs, error } = await db.from('documents').select('id, storage_path').eq('driver_id', driverId).neq('status', 'deleted');
  // A failed lookup must not put an approved driver back to draft.
  if (error) throw new Error('Could not list the driver documents');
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
  /** When the driver's newest document still held was uploaded. */
  last_upload_at: string | null;
};
export type RetentionLink = { driver_id: string; ends_at: string; rental_status: string };

/**
 * Why a driver's documents should be removed now, or null to keep them.
 * - Never while the driver is on a rental in progress.
 * - The licence has expired.
 * - Otherwise, when no driver of the same account is on a rental in progress, once the
 *   retention period has passed since the later of the driver's newest document upload
 *   and the end of the last booking linked to any driver of the same account (for a
 *   driver with no account, the last booking of that driver). A renter who uploads again
 *   before booking starts the clock again.
 * - With neither an upload nor a booking to time from, the documents are kept.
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
  const scope = driver.owner_id ? ownerLinks : links;
  if (scope.some((l) => l.rental_status === 'picked_up')) return null;
  const times = [...scope.map((l) => l.ends_at), ...(driver.last_upload_at ? [driver.last_upload_at] : [])].map((t) => new Date(t).getTime());
  if (times.length === 0 || times.some(Number.isNaN)) return null;
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  return Math.max(...times) < cutoff ? 'retention_period_elapsed' : null;
}

const PAGE = 1000;
const CHUNK = 100;

/**
 * Removes identity documents that are no longer needed (see retentionReason).
 * Signed agreements are kept as the rental record.
 */
export async function purgeExpiredDocuments(): Promise<{ drivers: number; documents: number }> {
  const db = createServiceClient();
  // Every query below throws on an error: a failed read must never narrow what is
  // known about a driver and so make documents look older than they are.
  const { data: settings, error: settingsError } = await db.from('app_settings').select('document_retention_days').eq('id', 1).single();
  if (settingsError) throw new Error('Could not load the retention setting');
  const days = settings?.document_retention_days ?? 0;
  const result = { drivers: 0, documents: 0 };
  if (days <= 0) return result;
  const now = new Date();

  // Every driver that still has documents, with its newest upload.
  const lastUpload = new Map<string, string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from('documents').select('driver_id, created_at').neq('status', 'deleted').order('id').range(from, from + PAGE - 1);
    if (error) throw new Error('Could not list documents');
    for (const row of data ?? []) {
      const driverId = row.driver_id as string;
      const at = row.created_at as string;
      const seen = lastUpload.get(driverId);
      if (!seen || new Date(at).getTime() > new Date(seen).getTime()) lastUpload.set(driverId, at);
    }
    if (!data || data.length < PAGE) break;
  }

  const ids = [...lastUpload.keys()];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data: drivers, error } = await db.from('drivers').select('id, owner_id, licence_expiry').in('id', ids.slice(i, i + CHUNK));
    if (error) throw new Error('Could not load drivers');
    const rows: RetentionDriver[] = (drivers ?? []).map((d) => ({
      id: d.id as string,
      owner_id: (d.owner_id as string | null) ?? null,
      licence_expiry: (d.licence_expiry as string | null) ?? null,
      last_upload_at: lastUpload.get(d.id as string) ?? null,
    }));

    // The bookings of these drivers and of every other driver of the same accounts.
    const owners = [...new Set(rows.map((d) => d.owner_id).filter((o): o is string => !!o))];
    let siblings: { id: string; owner_id: string }[] = [];
    if (owners.length) {
      const { data, error: siblingError } = await db.from('drivers').select('id, owner_id').in('owner_id', owners);
      if (siblingError) throw new Error('Could not load the drivers of the same accounts');
      siblings = (data ?? []) as { id: string; owner_id: string }[];
    }
    const ownerOf = new Map<string, string | null>(rows.map((d) => [d.id, d.owner_id]));
    for (const s of siblings) ownerOf.set(s.id, s.owner_id);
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
