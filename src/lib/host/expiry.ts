import 'server-only';
import { ownerContact } from '../drivers';
import { enqueueEmail } from '../email/outbox';
import { expiredPapers, type PaperKind } from '../handover-rules';
import { createServiceClient } from '../supabase/server';
import { klDateKey } from '../time';
import type { Host, Vehicle, VehicleModel } from '../types';
import { carName } from './listings';

/** A host is reminded this many days before a paper runs out (and on the day itself). */
export const EXPIRY_REMINDER_DAYS = 30;

type Papers = Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'>;

const DAY = 86_400_000;
const dayNumber = (dateKey: string) => Date.parse(`${dateKey}T00:00:00Z`) / DAY;

/** Whole days from today (in Kuala Lumpur) to a date key (YYYY-MM-DD). Negative once it has passed. */
export function daysUntil(dateKey: string, today: Date): number {
  return Math.round(dayNumber(dateKey) - dayNumber(klDateKey(today)));
}

const PAPERS: { kind: PaperKind; field: keyof Papers }[] = [
  { kind: 'road_tax', field: 'road_tax_expiry' },
  { kind: 'insurance', field: 'insurance_expiry' },
];

/** The papers that run out within the reminder window: today or in the next 30 days, never one already expired. */
export function remindablePapers(vehicle: Papers, today: Date): { kind: PaperKind; expiry: string; days: number }[] {
  return PAPERS.flatMap(({ kind, field }) => {
    const expiry = vehicle[field];
    if (!expiry) return [];
    const days = daysUntil(expiry, today);
    return days >= 0 && days <= EXPIRY_REMINDER_DAYS ? [{ kind, expiry, days }] : [];
  });
}

type ListedCar = Vehicle & { vehicle_models: Pick<VehicleModel, 'name'> | null; hosts: Pick<Host, 'user_id' | 'status' | 'display_name' | 'legal_name'> | null };

/** Every listed car with its type name and host. A car that is not listed is not rented, so it needs no reminder. */
async function listedCars(): Promise<ListedCar[]> {
  const { data, error } = await createServiceClient()
    .from('vehicles')
    .select('*, vehicle_models(name), hosts(user_id, status, display_name, legal_name)')
    .eq('listing_status', 'listed');
  if (error) throw new Error('Could not load the listed cars');
  return (data ?? []) as unknown as ListedCar[];
}

const nameOf = (car: ListedCar) => carName(car.vehicle_models ?? { name: '' }, car);

/**
 * Emails the host of each listed car once per paper and expiry date, starting 30 days before it runs
 * out. The business host has no account, so its reminders go to the admin alert address. A paper that
 * has already expired gets no reminder (the admin is told instead, see flagExpiredListings).
 * Returns how many reminders were due; the outbox keeps each to one email, and a paper already queued
 * is skipped before any account lookup.
 */
export async function sendExpiryReminders(): Promise<number> {
  const db = createServiceClient();
  const today = new Date();
  let due = 0;
  for (const car of await listedCars()) {
    if (car.hosts?.status !== 'approved') continue;
    const papers = remindablePapers(car, today).map((paper) => ({ ...paper, key: `expiry:${car.id}:${paper.kind}:${paper.expiry}` }));
    if (papers.length === 0) continue;
    due += papers.length;
    try {
      // Already queued (or sent) for this paper and date: skip before the account lookup below.
      const { data: queued, error } = await db.from('email_outbox').select('dedupe_key').in('dedupe_key', papers.map((p) => p.key));
      if (error) throw new Error('outbox lookup failed');
      const queuedKeys = new Set((queued ?? []).map((row) => row.dedupe_key));
      const fresh = papers.filter((p) => !queuedKeys.has(p.key));
      if (fresh.length === 0) continue;
      // The business host has no account: its mail goes to the admin address, in Malay, and links to the admin page.
      const isBusiness = !car.hosts.user_id;
      const contact = isBusiness ? { email: 'admin', locale: 'ms' as const } : await ownerContact(car.hosts.user_id);
      if (!contact) continue;
      for (const paper of fresh) {
        await enqueueEmail({
          dedupeKey: paper.key,
          to: contact.email,
          locale: contact.locale,
          template: 'host_document_expiring',
          data: {
            name: car.hosts.display_name || car.hosts.legal_name,
            car: nameOf(car),
            registration_no: car.registration_no,
            paper: paper.kind,
            expiry: paper.expiry,
            days: paper.days,
            vehicle_id: car.id,
            admin: isBusiness,
          },
        });
      }
    } catch (err) {
      // One car's failed lookup must not stop the others. No names or addresses in the log.
      console.error('[expiry] could not queue a reminder', err instanceof Error ? err.message : 'error');
    }
  }
  return due;
}

/**
 * Tells the admin once per paper and expiry date when a listed car's road tax or insurance has run out.
 * The car stays listed: a quote for it and a pickup are refused by the database and by the handover
 * check, so no renter is handed a car without papers. Returns how many expired papers were found.
 */
export async function flagExpiredListings(): Promise<number> {
  const todayKey = klDateKey(new Date());
  let found = 0;
  for (const car of await listedCars()) {
    try {
      for (const kind of expiredPapers(car, todayKey)) {
        const expiry = (kind === 'road_tax' ? car.road_tax_expiry : car.insurance_expiry) as string;
        found += 1;
        await enqueueEmail({
          dedupeKey: `expired:${car.id}:${kind}:${expiry}`,
          to: 'admin',
          locale: 'ms',
          template: 'admin_listing_expired',
          data: {
            name: car.hosts?.display_name || car.hosts?.legal_name || '',
            car: nameOf(car),
            registration_no: car.registration_no,
            paper: kind,
            expiry,
            vehicle_id: car.id,
          },
        });
      }
    } catch (err) {
      // One car's failure must not stop the others. No names or addresses in the log.
      console.error('[expiry] could not flag an expired listing', err instanceof Error ? err.message : 'error');
    }
  }
  return found;
}
