import 'server-only';
import { audit } from '../audit';
import { assertAdmin, type SessionUser } from '../auth';
import { formatRM } from '../money';
import { pct } from '../pricing';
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

/** The ledger key of the adjustment a rental refund makes to the host's earning: once per refund. */
export const refundAdjustmentKey = (refundId: string): string => `refund-adjust:${refundId}`;

/**
 * What a rental refund takes off the host's earning: the refund less the platform's commission on it, at the
 * booking's rate, rounded to the nearest sen (pct, half a sen up). The host earned the rental less the commission,
 * so a refund of the whole rental takes off the whole earning.
 */
export function refundDeductionSen(refundSen: number, commissionPct: number): number {
  return Math.max(0, refundSen - pct(refundSen, commissionPct));
}

export type RefundDeduction =
  /** paidOut: the booking's earning was already in a payout, so this negative entry is carried to the next one. */
  | { status: 'recorded' | 'duplicate'; amountSen: number; paidOut: boolean }
  | { status: 'not_applicable'; reason: 'business_host' | 'not_returned' | 'no_earning' | 'nothing_left' }
  | { status: 'failed' };

const REFUND_ADJUST_PREFIX = 'refund-adjust:';

/**
 * Takes a rental refund off the earning of a returned community booking: one negative adjustment on the host's
 * ledger, keyed on the refund (refund-adjust:{refundId}), so it is never written twice. Nothing for the business host,
 * a booking not returned or one whose earning was never recorded. All the refund adjustments of a booking together
 * never take off more than its earning. The entry is open (not in a payout): when the earning was already paid out,
 * it is taken off the host's next payout, and the result says so. Audited without any bank details.
 * Called for a rental refund only; a deposit or service fee refund never changes what the host earned.
 */
export async function deductRefundFromEarning(input: { bookingId: string; refundId: string; refundSen: number; actor: SessionUser }): Promise<RefundDeduction> {
  const { bookingId, refundId, refundSen, actor } = input;
  const db = createServiceClient();
  const { data: booking, error: bookingError } = await db.from('bookings').select('id, host_id, rental_status, commission_pct').eq('id', bookingId).maybeSingle();
  if (bookingError || !booking) return { status: 'failed' };
  const { data: host, error: hostError } = await db.from('hosts').select('is_business').eq('id', booking.host_id).maybeSingle();
  if (hostError || !host) return { status: 'failed' };
  if (host.is_business) return { status: 'not_applicable', reason: 'business_host' };
  if (booking.rental_status !== 'returned') return { status: 'not_applicable', reason: 'not_returned' };

  const { data: rows, error: ledgerError } = await db.from('host_ledger').select('amount_sen, idempotency_key, payout_id').eq('booking_id', bookingId);
  if (ledgerError) return { status: 'failed' };
  const entries = (rows ?? []) as Pick<LedgerEntry, 'amount_sen' | 'idempotency_key' | 'payout_id'>[];
  const earning = entries.find((e) => e.idempotency_key === `earning:${bookingId}`);
  if (!earning) return { status: 'not_applicable', reason: 'no_earning' };
  const paidOut = earning.payout_id !== null;
  const key = refundAdjustmentKey(refundId);
  const existing = entries.find((e) => e.idempotency_key === key);
  if (existing) return { status: 'duplicate', amountSen: -existing.amount_sen, paidOut };

  const alreadyTaken = -entries.filter((e) => e.idempotency_key.startsWith(REFUND_ADJUST_PREFIX)).reduce((sum, e) => sum + e.amount_sen, 0);
  const amountSen = Math.min(refundDeductionSen(refundSen, Number(booking.commission_pct ?? 0)), earning.amount_sen - alreadyTaken);
  if (amountSen <= 0) return { status: 'not_applicable', reason: 'nothing_left' };

  const { data: recorded, error } = await db.rpc('record_host_ledger_entry', {
    p_host_id: booking.host_id,
    p_booking_id: bookingId,
    p_kind: 'adjustment',
    p_amount_sen: -amountSen,
    p_note: `Bayaran balik sewa kepada penyewa (${formatRM(refundSen)}) / Rental refunded to the renter (${formatRM(refundSen)})`,
    p_idempotency_key: key,
    p_actor: actor.id,
  });
  if (error) return { status: 'failed' };
  if (recorded === 'recorded') {
    await audit({
      actor,
      action: 'host_ledger.refund_adjustment',
      bookingId,
      entityType: 'booking',
      entityId: bookingId,
      metadata: { host_id: booking.host_id, refund_id: refundId, refund_sen: refundSen, amount_sen: -amountSen, commission_pct: Number(booking.commission_pct ?? 0), earning_paid_out: paidOut },
    });
  }
  return { status: recorded === 'recorded' ? 'recorded' : 'duplicate', amountSen, paidOut };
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
