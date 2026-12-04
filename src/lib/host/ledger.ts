import 'server-only';
import { audit } from '../audit';
import { assertAdmin } from '../auth';
import { createServiceClient, createUserClient } from '../supabase/server';
import type { Host, HostPayout, LedgerEntry } from '../types';
import { assertHost } from './auth';

/** Returned bookings whose missed earning the scheduled task records per run; the rest wait for the next run. */
const CATCH_UP_BATCH = 20;

/** True when an entry counts towards what is owed now: not paid out yet, and payable. */
export function isPayable(entry: Pick<LedgerEntry, 'payout_id' | 'payable_at'>, now = Date.now()): boolean {
  return entry.payout_id === null && Date.parse(entry.payable_at) <= now;
}

/** What is owed now on these entries: the sum of the payable ones not paid out yet (host_balance in the database). */
export function balanceOf(entries: Pick<LedgerEntry, 'payout_id' | 'payable_at' | 'amount_sen'>[], now = Date.now()): number {
  return entries.filter((e) => isPayable(e, now)).reduce((sum, e) => sum + e.amount_sen, 0);
}

/**
 * The columns a host may read (column-level grants in 20261204000500): who made an entry, and the admin's payout
 * note and who paid, stay with the admin pages, which read through the service client.
 */
const HOST_LEDGER_COLUMNS = 'id, host_id, booking_id, kind, amount_sen, payable_at, payout_id, note, created_at';
const HOST_PAYOUT_COLUMNS = 'id, host_id, amount_sen, reference, paid_at';

/** A host's view of a ledger entry, with the reference of its booking when it has one. */
export type HostLedgerEntry = Omit<LedgerEntry, 'idempotency_key' | 'created_by'> & { booking_reference: string | null };
/** A host's view of a payout. */
export type HostPayoutView = Omit<HostPayout, 'note' | 'paid_by'>;

/**
 * The signed-in host's ledger, newest first, read as the host (row level security). The booking references come
 * from the host_bookings view. Filtered to the host's own rows, as an admin who is also a host could read them all.
 */
export async function listHostLedger(): Promise<HostLedgerEntry[]> {
  const { host } = await assertHost();
  const supabase = await createUserClient();
  const { data, error } = await supabase.from('host_ledger').select(HOST_LEDGER_COLUMNS).eq('host_id', host.id).order('created_at', { ascending: false });
  if (error) throw new Error('Could not load the ledger');
  const entries = (data ?? []) as Omit<HostLedgerEntry, 'booking_reference'>[];
  const bookingIds = [...new Set(entries.map((e) => e.booking_id).filter((id): id is string => !!id))];
  const references = new Map<string, string>();
  if (bookingIds.length) {
    const { data: bookings, error: bookingsError } = await supabase.from('host_bookings').select('id, reference').in('id', bookingIds);
    if (bookingsError) throw new Error('Could not load the bookings');
    for (const b of (bookings ?? []) as { id: string; reference: string }[]) references.set(b.id, b.reference);
  }
  return entries.map((e) => ({ ...e, booking_reference: e.booking_id ? (references.get(e.booking_id) ?? null) : null }));
}

/** The signed-in host's payouts, newest first, read as the host. */
export async function listHostPayouts(): Promise<HostPayoutView[]> {
  const { host } = await assertHost();
  const { data, error } = await (await createUserClient()).from('host_payouts').select(HOST_PAYOUT_COLUMNS).eq('host_id', host.id).order('paid_at', { ascending: false });
  if (error) throw new Error('Could not load the payouts');
  return (data ?? []) as HostPayoutView[];
}

/** An entry the admin's payouts page lists: not paid out yet and payable now, on the database's clock. */
export type PayableEntry = Pick<LedgerEntry, 'id' | 'host_id' | 'booking_id' | 'kind' | 'amount_sen' | 'note' | 'created_at'> & {
  booking_reference: string | null;
};

/**
 * Admin: every community host owed something now, with what they are owed, the entries that make it up, and how
 * many, the most owed first. The business host is paid directly and is never listed. The host rows carry the bank
 * details. What is payable is decided by the database's clock (payable_host_entries), as host_balance and
 * record_host_payout decide it, so the amount shown is the amount a payout checks against.
 */
export async function listPayable(): Promise<{ host: Host; balanceSen: number; entries: number; items: PayableEntry[] }[]> {
  await assertAdmin();
  const db = createServiceClient();
  const { data, error } = await db.rpc('payable_host_entries');
  if (error) throw new Error('Could not load the ledger');
  const totals = new Map<string, { balanceSen: number; entries: number; items: PayableEntry[] }>();
  for (const row of (data ?? []) as PayableEntry[]) {
    const total = totals.get(row.host_id) ?? { balanceSen: 0, entries: 0, items: [] };
    total.balanceSen += row.amount_sen;
    total.entries += 1;
    total.items.push(row);
    totals.set(row.host_id, total);
  }
  const owed = [...totals].filter(([, t]) => t.balanceSen > 0).map(([id]) => id);
  if (!owed.length) return [];
  const { data: hosts, error: hostsError } = await db.from('hosts').select('*').in('id', owed).eq('is_business', false);
  if (hostsError) throw new Error('Could not load the hosts');
  return ((hosts ?? []) as Host[])
    .map((host) => ({ host, ...totals.get(host.id)! }))
    .sort((a, b) => b.balanceSen - a.balanceSen);
}

/**
 * Records the earning of a booking whose return was just confirmed. Best effort: a failure never undoes the return.
 * It is logged and audited, and the scheduled task records the earning later (recordMissedEarnings).
 */
export async function recordReturnEarning(bookingId: string): Promise<void> {
  try {
    const { error } = await createServiceClient().rpc('record_host_earning', { p_booking_id: bookingId });
    if (!error) return;
    console.error('[ledger] earning not recorded', bookingId, error.code ?? error.message);
    await audit({ action: 'host_earning.failed', bookingId, entityType: 'booking', entityId: bookingId, metadata: { code: error.code ?? null } });
  } catch (err) {
    console.error('[ledger] earning not recorded', bookingId, err instanceof Error ? err.message : 'error');
    await audit({ action: 'host_earning.failed', bookingId, entityType: 'booking', entityId: bookingId, metadata: { code: null } });
  }
}

/** The scheduled task: records the earnings of returned community bookings that have none yet, a few per run. */
export async function recordMissedEarnings(): Promise<number> {
  const { data, error } = await createServiceClient().rpc('record_missed_host_earnings', { p_limit: CATCH_UP_BATCH });
  if (error) throw new Error(`missed earnings not recorded: ${error.code}`);
  return (data as number | null) ?? 0;
}
