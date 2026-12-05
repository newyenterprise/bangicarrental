import 'server-only';
import { audit } from './audit';
import { enqueueEmail } from './email/outbox';
import { readHandoverNotes } from './handover-notes';
import type { SessionUser } from './auth';
import { issueRefund, refundable } from './refunds';
import { createServiceClient } from './supabase/server';
import type { Booking, DepositTransaction, Refund } from './types';

/** Bookings released per scheduled run; the rest wait for the next minute. */
const RELEASE_BATCH = 20;
/** Forgotten deposits given a release time per scheduled run; the rest wait for the next minute. */
const CATCH_UP_BATCH = 20;
/**
 * Why the scheduled task held a deposit whose refund cannot succeed by retrying. Shown to the admin only: like
 * every hold reason it is written to the hold's audit entry, never to the booking, whose every column the renter reads.
 */
export const RELEASE_FAILED_REASON = 'Bayaran balik automatik gagal / Automatic refund failed';
/** The audit actions that hold a deposit back; their metadata carries the reason ('reason') and who held it ('by'). */
export const HOLD_ACTIONS = ['deposit.held', 'deposit.release_failed'] as const;
/**
 * Refusals that the same request would meet again: the database turned the refund down, or the refund itself
 * failed (its row is 'failed'). A read or settle error, or an error with no code, may pass on the next run.
 */
const PERMANENT_FAILURES = new Set(['PROVIDER_FAILED', 'EXCEEDS_PAID', 'NOT_ONLINE_DEPOSIT', 'NO_PAYMENT', 'NOT_FOUND', 'NOT_SETTLED', 'INVALID_AMOUNT', 'INVALID_PURPOSE', 'REASON_REQUIRED']);
/** The refund's reason, which the renter sees in the refund email. */
const RELEASE_REASON = 'Baki deposit dipulangkan selepas kereta dipulangkan / What is left of the deposit, returned after the car came back';

/** What is left of a deposit after its deductions, what was returned and the refunds of it still pending. Never below 0. */
export function depositLeft(depositSen: number, deductions: number, returned: number, pendingRefunds: number): number {
  return Math.max(0, depositSen - deductions - returned - pendingRefunds);
}

/**
 * Called when a return is confirmed (or a problem is marked on a confirmed return). Only a deposit paid online
 * and still held is touched; a booking whose deposit was taken at pickup keeps its old handling. With a problem
 * the deposit is held back, with the handover's problem note as the reason (in the audit entry only), until the
 * admin releases it; the release time is left as it was. Without one it is released deposit_release_hours from now.
 */
export async function scheduleDepositRelease(bookingId: string, problem: boolean): Promise<void> {
  const db = createServiceClient();
  let change: Partial<Booking>;
  let reason: string | null = null;
  if (problem) {
    // The note is the latest problem note on the booking (handover_notes, which the renter cannot read).
    const notes = await readHandoverNotes(bookingId, db);
    change = { deposit_hold: true };
    reason = (notes.problem ?? '').trim() || null;
  } else {
    const { data: settings, error } = await db.from('app_settings').select('deposit_release_hours').eq('id', 1).single();
    if (error || !settings) throw new Error(`release hours not read: ${error?.code}`);
    change = { deposit_release_at: new Date(Date.now() + settings.deposit_release_hours * 3600_000).toISOString() };
  }
  const { data: changed, error } = await db
    .from('bookings')
    .update({ ...change, updated_at: new Date().toISOString() })
    .eq('id', bookingId)
    .eq('deposit_online', true)
    .eq('deposit_status', 'collected')
    .select('id');
  if (error) throw new Error(`deposit release not scheduled: ${error.code}`);
  if (!changed?.length) return;
  await audit({
    action: problem ? 'deposit.held' : 'deposit.release_scheduled',
    bookingId,
    entityType: 'booking',
    entityId: bookingId,
    metadata: problem ? { by: 'return_problem', reason } : { release_at: change.deposit_release_at },
  });
}

/** What cancelling did to the deposit: paid online and now due back, none paid online to return, or not set yet. */
export type CancelledDeposit = 'due' | 'none' | 'failed';

/**
 * After a cancellation (every cancel path calls this once cancel_booking returned true): a deposit paid online and
 * still held is due back now, with any hold lifted, so the scheduled task returns it through the normal release.
 * Audited in the database. On failure the cancellation stands and the scheduled task's catch-up sets it later.
 */
export async function returnDepositAfterCancel(bookingId: string, actor: SessionUser | null): Promise<CancelledDeposit> {
  const { data, error } = await createServiceClient().rpc('schedule_cancelled_deposit_release', { p_booking_id: bookingId, p_actor: actor?.id ?? null });
  if (error) {
    console.error('[deposit] cancelled deposit not scheduled', bookingId, error.code);
    return 'failed';
  }
  return data === 'scheduled' || data === 'already' ? 'due' : 'none';
}

/**
 * How releasing a deposit ended: refunded to the card, waiting in the refund queue for the admin's bank
 * transfer, already started earlier (the same idempotency key), nothing left to return, skipped because the
 * deposit is held back (scheduled task only), or failed; a permanent failure will not pass by retrying.
 */
export type ReleaseOutcome =
  | { kind: 'card' | 'transfer' | 'already' | 'nothing_left'; amountSen: number }
  | { kind: 'held' }
  | { kind: 'failed'; code: string; permanent: boolean };

/** A refund as releaseDeposit reads it (the shared Refund type leaves the key out). */
type RefundRow = Pick<Refund, 'purpose' | 'amount_sen' | 'status'> & { idempotency_key: string | null };

type ReleaseBooking = Pick<
  Booking,
  'id' | 'rental_total_sen' | 'pickup_fee_sen' | 'return_fee_sen' | 'service_fee_sen' | 'deposit_sen' | 'deposit_online' | 'deposit_status' | 'deposit_hold'
>;

const failed = (code: string): ReleaseOutcome => ({ kind: 'failed', code, permanent: PERMANENT_FAILURES.has(code) });

/**
 * The release's idempotency key: deposit-release:{bookingId} for the first attempt, then
 * deposit-release:{bookingId}:{k} after k release refunds of this booking failed, so a new attempt after a
 * failure is a new refund, while two attempts between failures share one key and never refund twice.
 */
export function releaseKey(bookingId: string, refunds: Pick<RefundRow, 'idempotency_key' | 'status'>[]): string {
  const base = `deposit-release:${bookingId}`;
  const failures = refunds.filter((r) => r.status === 'failed' && (r.idempotency_key === base || !!r.idempotency_key?.startsWith(`${base}:`))).length;
  return failures > 0 ? `${base}:${failures}` : base;
}

/**
 * Returns what is left of one booking's online deposit (refundable().deposit) through issueRefund, with the key
 * from releaseKey(). When nothing is left and no deposit refund is pending, the deposit is settled. On success the
 * release time is cleared; on failure it is kept. The scheduled task (no actor) leaves a deposit held back since it
 * listed it alone; the admin's "return now" clears the hold before calling this.
 */
export async function releaseDeposit(bookingId: string, actor: SessionUser | null): Promise<ReleaseOutcome> {
  const db = createServiceClient();
  const [bookingRead, refundsRead, depositsRead] = await Promise.all([
    db.from('bookings').select('id, rental_total_sen, pickup_fee_sen, return_fee_sen, service_fee_sen, deposit_sen, deposit_online, deposit_status, deposit_hold').eq('id', bookingId).maybeSingle(),
    db.from('refunds').select('purpose, amount_sen, status, idempotency_key').eq('booking_id', bookingId),
    db.from('deposit_transactions').select('kind, amount_sen, idempotency_key').eq('booking_id', bookingId),
  ]);
  if (bookingRead.error || refundsRead.error || depositsRead.error) return failed('READ_FAILED');
  const booking = bookingRead.data as ReleaseBooking | null;
  if (!booking) return failed('NOT_FOUND');
  if (!booking.deposit_online) return failed('NOT_ONLINE_DEPOSIT');
  // Held back after the scheduled task listed it: the timer stays, for the admin's release.
  if (!actor && booking.deposit_hold) return { kind: 'held' };
  const refunds = (refundsRead.data ?? []) as RefundRow[];

  const done = async (outcome: Extract<ReleaseOutcome, { amountSen: number }>): Promise<ReleaseOutcome> => {
    const { error } = await db.from('bookings').update({ deposit_release_at: null }).eq('id', bookingId);
    // Harmless if it stays: the next run finds nothing left, or the refund already made under the same key.
    if (error) console.error('[deposit] release time not cleared', bookingId, error.code);
    await audit({ actor, action: 'deposit.released', bookingId, entityType: 'booking', entityId: bookingId, metadata: { outcome: outcome.kind, amount_sen: outcome.amountSen } });
    return outcome;
  };

  if (booking.deposit_status !== 'collected') return done({ kind: 'nothing_left', amountSen: 0 });
  const left = refundable(
    booking,
    refunds,
    (depositsRead.data ?? []) as Pick<DepositTransaction, 'kind' | 'amount_sen' | 'idempotency_key'>[],
  ).deposit;

  if (left <= 0) {
    // Deductions or refunds already cover the deposit; settle it unless a refund of it is still pending.
    const { data: settled, error } = await db.rpc('settle_used_deposit', { p_booking_id: bookingId, p_actor: actor?.id ?? null });
    if (error) return failed('SETTLE_FAILED');
    if (settled === 'left') return failed('NOT_SETTLED');
    return done({ kind: 'nothing_left', amountSen: 0 });
  }

  const result = await issueRefund({ bookingId, purpose: 'deposit', amountSen: left, reason: RELEASE_REASON, idempotencyKey: releaseKey(bookingId, refunds), actor });
  if (!result.ok) return failed(result.code);
  // A failed refund row, new or returned again for its key: the same request cannot succeed.
  if (result.status === 'failed') return failed('PROVIDER_FAILED');
  if (result.duplicate) return done({ kind: 'already', amountSen: left });
  return done({ kind: result.byTransfer ? 'transfer' : 'card', amountSen: left });
}

/**
 * Takes a deposit whose release failed for good out of the scheduled task's queue: it is held back, with a
 * system reason in the audit entry, and the admin is emailed once (the booking and the error code, nothing about
 * the bank account) and sees it on Today. They can return it with "return now" (a new attempt under a new key) or
 * the Refund form.
 */
async function holdAfterFailure(bookingId: string, code: string): Promise<void> {
  const { error } = await createServiceClient()
    .from('bookings')
    .update({ deposit_hold: true, updated_at: new Date().toISOString() })
    .eq('id', bookingId)
    .eq('deposit_status', 'collected');
  if (error) console.error('[deposit] failed release not held', bookingId, error.code);
  await audit({ action: 'deposit.release_failed', bookingId, entityType: 'booking', entityId: bookingId, metadata: { code, reason: RELEASE_FAILED_REASON } });
  await enqueueEmail({ dedupeKey: `deposit_release_failed:${bookingId}`, to: 'admin', locale: 'ms', template: 'admin_deposit_release_failed', bookingId, data: { code } });
}

/** Why a deposit is held back, from the latest hold audit entry: the reason, who held it, when, and whether a failed release did. */
export type HoldReason = { reason: string | null; by: string | null; at: string; releaseFailed: boolean };

type HoldAuditRow = { booking_id: string | null; action: string; metadata: Record<string, unknown> | null; created_at: string };

/** The latest hold of each booking among audit entries of HOLD_ACTIONS, newest first or in any order. */
export function latestHolds(rows: HoldAuditRow[]): Map<string, HoldReason> {
  const holds = new Map<string, HoldReason>();
  for (const row of [...rows].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
    if (!row.booking_id || holds.has(row.booking_id) || !(HOLD_ACTIONS as readonly string[]).includes(row.action)) continue;
    const meta = row.metadata ?? {};
    const reason = typeof meta.reason === 'string' && meta.reason.trim() ? meta.reason : null;
    const releaseFailed = row.action === 'deposit.release_failed';
    holds.set(row.booking_id, { reason, by: releaseFailed ? 'system' : typeof meta.by === 'string' ? meta.by : null, at: row.created_at, releaseFailed });
  }
  return holds;
}

/** Admin pages only (read with the service client after the admin check): why each of these deposits is held back. */
export async function readHoldReasons(bookingIds: string[]): Promise<Map<string, HoldReason>> {
  if (!bookingIds.length) return new Map();
  const { data, error } = await createServiceClient()
    .from('audit_log')
    .select('booking_id, action, metadata, created_at')
    .in('booking_id', bookingIds)
    .in('action', [...HOLD_ACTIONS])
    .order('created_at', { ascending: false });
  if (error) throw new Error(`hold reasons not read: ${error.code}`);
  return latestHolds((data ?? []) as HoldAuditRow[]);
}

/**
 * The scheduled task: returns every online deposit that is held, not held back, and due. One booking's failure
 * is logged and does not stop the others. A failure that retrying cannot fix holds the deposit back for the admin,
 * so failed bookings never fill the batch; after any other failure the release time stays, so the next run tries
 * again. Returns how many bookings were dealt with.
 */
export async function releaseDueDeposits(): Promise<number> {
  const { data: due, error } = await createServiceClient()
    .from('bookings')
    .select('id')
    .eq('deposit_online', true)
    .eq('deposit_status', 'collected')
    .eq('deposit_hold', false)
    .lte('deposit_release_at', new Date().toISOString())
    .order('deposit_release_at')
    .limit(RELEASE_BATCH);
  if (error) throw new Error(`due deposits not read: ${error.code}`);
  let released = 0;
  for (const { id } of (due ?? []) as { id: string }[]) {
    try {
      const outcome = await releaseDeposit(id, null);
      if (outcome.kind === 'failed') {
        console.error('[deposit] release failed', id, outcome.code);
        if (outcome.permanent) await holdAfterFailure(id, outcome.code);
      } else if (outcome.kind !== 'held') released++;
    } catch (err) {
      console.error('[deposit] release failed', id, err instanceof Error ? err.message : 'error');
    }
  }
  return released;
}

/**
 * The scheduled task's catch-up: gives a release time to online deposits nobody is returning (the step after a
 * return or a cancellation failed, or a deposit refund failed later), a few per run, audited as the system
 * (schedule_missed_deposit_releases). A deposit with a refund of it pending or paid, or held back, is never taken.
 * Returns how many it scheduled.
 */
export async function scheduleMissedReleases(): Promise<number> {
  const { data, error } = await createServiceClient().rpc('schedule_missed_deposit_releases', { p_limit: CATCH_UP_BATCH });
  if (error) throw new Error(`missed deposit releases not scheduled: ${error.code}`);
  return (data as number | null) ?? 0;
}

/** How passing a deposit deduction on to the host ended. */
export type AwardOutcome =
  | { ok: true; duplicate: boolean; amountSen: number }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_DEDUCTION' | 'BUSINESS_HOST' | 'INVALID_AMOUNT' | 'EXCEEDS_DEDUCTION' | 'NOTE_REQUIRED' | 'FAILED' };

/**
 * Passes (part of) a deposit deduction on to the host of a community booking, for the damage or loss it paid for:
 * a 'deposit_award' entry on the host's ledger, never more than the deduction, and once per deduction (its key is
 * 'award:<deposit transaction id>'). The business host keeps its deductions and gets no entry.
 */
export async function awardDeduction(input: { bookingId: string; depositTransactionId: string; amountSen: number; note: string; actor: SessionUser }): Promise<AwardOutcome> {
  const { bookingId, depositTransactionId, amountSen, actor } = input;
  const note = input.note.trim().slice(0, 1000);
  if (!Number.isInteger(amountSen) || amountSen <= 0) return { ok: false, code: 'INVALID_AMOUNT' };
  if (!note) return { ok: false, code: 'NOTE_REQUIRED' };
  const db = createServiceClient();
  const [deductionRead, bookingRead] = await Promise.all([
    db.from('deposit_transactions').select('id, kind, amount_sen').eq('id', depositTransactionId).eq('booking_id', bookingId).maybeSingle(),
    db.from('bookings').select('host_id').eq('id', bookingId).maybeSingle(),
  ]);
  if (deductionRead.error || bookingRead.error) return { ok: false, code: 'FAILED' };
  const deduction = deductionRead.data as Pick<DepositTransaction, 'id' | 'kind' | 'amount_sen'> | null;
  if (!deduction || !bookingRead.data) return { ok: false, code: 'NOT_FOUND' };
  if (deduction.kind !== 'deduction') return { ok: false, code: 'NOT_DEDUCTION' };
  if (amountSen > deduction.amount_sen) return { ok: false, code: 'EXCEEDS_DEDUCTION' };
  const hostId = bookingRead.data.host_id as string;
  const { data: host, error: hostError } = await db.from('hosts').select('is_business').eq('id', hostId).maybeSingle();
  if (hostError) return { ok: false, code: 'FAILED' };
  if (!host) return { ok: false, code: 'NOT_FOUND' };
  if (host.is_business) return { ok: false, code: 'BUSINESS_HOST' };

  const { data, error } = await db.rpc('record_host_ledger_entry', {
    p_host_id: hostId,
    p_booking_id: bookingId,
    p_kind: 'deposit_award',
    p_amount_sen: amountSen,
    p_note: note,
    p_idempotency_key: `award:${deduction.id}`,
    p_actor: actor.id,
  });
  if (error) {
    const code = (['BUSINESS_HOST', 'NOT_FOUND', 'INVALID_AMOUNT', 'NOTE_REQUIRED'] as const).find((c) => error.message?.includes(c));
    return { ok: false, code: code ?? 'FAILED' };
  }
  if (data === 'duplicate') return { ok: true, duplicate: true, amountSen };
  await audit({
    actor,
    action: 'host_ledger.deposit_award',
    bookingId,
    entityType: 'deposit_transaction',
    entityId: deduction.id,
    metadata: { host_id: hostId, amount_sen: amountSen, deduction_sen: deduction.amount_sen },
  });
  return { ok: true, duplicate: false, amountSen };
}
