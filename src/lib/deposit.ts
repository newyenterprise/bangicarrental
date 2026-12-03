import 'server-only';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { issueRefund, refundable } from './refunds';
import { createServiceClient } from './supabase/server';
import type { Booking, DepositTransaction, Refund } from './types';

/** Bookings released per scheduled run; the rest wait for the next minute. */
const RELEASE_BATCH = 20;
/** The refund's reason, which the renter sees in the refund email. */
const RELEASE_REASON = 'Baki deposit dipulangkan selepas kereta dipulangkan / What is left of the deposit, returned after the car came back';

/** What is left of a deposit after its deductions, what was returned and the refunds of it still pending. Never below 0. */
export function depositLeft(depositSen: number, deductions: number, returned: number, pendingRefunds: number): number {
  return Math.max(0, depositSen - deductions - returned - pendingRefunds);
}

/**
 * Called when a return is confirmed (or a problem is marked on a confirmed return). Only a deposit paid online
 * and still held is touched; a booking whose deposit was taken at pickup keeps its old handling. With a problem
 * the deposit is held back, with the handover's problem note as the reason, until the admin releases it; the
 * release time is left as it was. Without one it is released deposit_release_hours from now.
 */
export async function scheduleDepositRelease(bookingId: string, problem: boolean): Promise<void> {
  const db = createServiceClient();
  let change: Partial<Booking>;
  if (problem) {
    const { data: handover, error } = await db.from('handovers').select('problem_note').eq('booking_id', bookingId).eq('kind', 'return').maybeSingle();
    if (error) throw new Error(`return problem not read: ${error.code}`);
    change = { deposit_hold: true, deposit_hold_reason: (handover?.problem_note ?? '').trim() || null };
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
    metadata: problem ? { by: 'return_problem' } : { release_at: change.deposit_release_at },
  });
}

/**
 * How releasing a deposit ended: refunded to the card, waiting in the refund queue for the admin's bank
 * transfer, already started earlier (the same idempotency key), or nothing left to return.
 */
export type ReleaseOutcome = { kind: 'card' | 'transfer' | 'already' | 'nothing_left'; amountSen: number } | { kind: 'failed'; code: string };

type ReleaseBooking = Pick<Booking, 'id' | 'rental_total_sen' | 'service_fee_sen' | 'deposit_sen' | 'deposit_online' | 'deposit_status'>;

/**
 * Returns what is left of one booking's online deposit (refundable().deposit) through issueRefund, with the key
 * deposit-release:{bookingId}, so a retry or a second caller never refunds twice. When nothing is left and no
 * deposit refund is pending, the deposit is settled. On success the release time is cleared; on failure it is
 * kept, so the scheduled task tries again. Shared by the scheduled task and the admin's "return now".
 */
export async function releaseDeposit(bookingId: string, actor: SessionUser | null): Promise<ReleaseOutcome> {
  const db = createServiceClient();
  const [bookingRead, refundsRead, depositsRead] = await Promise.all([
    db.from('bookings').select('id, rental_total_sen, service_fee_sen, deposit_sen, deposit_online, deposit_status').eq('id', bookingId).maybeSingle(),
    db.from('refunds').select('purpose, amount_sen, status').eq('booking_id', bookingId),
    db.from('deposit_transactions').select('kind, amount_sen, idempotency_key').eq('booking_id', bookingId),
  ]);
  if (bookingRead.error || refundsRead.error || depositsRead.error) return { kind: 'failed', code: 'READ_FAILED' };
  const booking = bookingRead.data as ReleaseBooking | null;
  if (!booking) return { kind: 'failed', code: 'NOT_FOUND' };
  if (!booking.deposit_online) return { kind: 'failed', code: 'NOT_ONLINE_DEPOSIT' };

  const done = async (outcome: Exclude<ReleaseOutcome, { kind: 'failed' }>): Promise<ReleaseOutcome> => {
    const { error } = await db.from('bookings').update({ deposit_release_at: null }).eq('id', bookingId);
    // Harmless if it stays: the next run finds nothing left, or the refund already made under the same key.
    if (error) console.error('[deposit] release time not cleared', bookingId, error.code);
    await audit({ actor, action: 'deposit.released', bookingId, entityType: 'booking', entityId: bookingId, metadata: { outcome: outcome.kind, amount_sen: outcome.amountSen } });
    return outcome;
  };

  if (booking.deposit_status !== 'collected') return done({ kind: 'nothing_left', amountSen: 0 });
  const left = refundable(
    booking,
    (refundsRead.data ?? []) as Pick<Refund, 'purpose' | 'amount_sen' | 'status'>[],
    (depositsRead.data ?? []) as Pick<DepositTransaction, 'kind' | 'amount_sen' | 'idempotency_key'>[],
  ).deposit;

  if (left <= 0) {
    // Deductions or refunds already cover the deposit; settle it unless a refund of it is still pending.
    const { data: settled, error } = await db.rpc('settle_used_deposit', { p_booking_id: bookingId, p_actor: actor?.id ?? null });
    if (error) return { kind: 'failed', code: 'SETTLE_FAILED' };
    if (settled === 'left') return { kind: 'failed', code: 'NOT_SETTLED' };
    return done({ kind: 'nothing_left', amountSen: 0 });
  }

  const result = await issueRefund({ bookingId, purpose: 'deposit', amountSen: left, reason: RELEASE_REASON, idempotencyKey: `deposit-release:${bookingId}`, actor });
  if (!result.ok) return { kind: 'failed', code: result.code };
  if (result.status === 'failed') return { kind: 'failed', code: 'PROVIDER_FAILED' };
  if (result.duplicate) return done({ kind: 'already', amountSen: left });
  return done({ kind: result.byTransfer ? 'transfer' : 'card', amountSen: left });
}

/**
 * The scheduled task: returns every online deposit that is held, not held back, and due. One booking's failure
 * is logged and does not stop the others; its release time stays, so the next run tries again. Returns how many
 * bookings were dealt with.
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
      if (outcome.kind === 'failed') console.error('[deposit] release failed', id, outcome.code);
      else released++;
    } catch (err) {
      console.error('[deposit] release failed', id, err instanceof Error ? err.message : 'error');
    }
  }
  return released;
}
