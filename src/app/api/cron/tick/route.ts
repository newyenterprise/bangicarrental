import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { settlePendingCancellations } from '@/lib/cancellation';
import { cancelForExpiredPapers, enforceVerificationDeadlines } from '@/lib/deadlines';
import { releaseDueDeposits, scheduleMissedReleases } from '@/lib/deposit';
import { processOutbox } from '@/lib/email/outbox';
import { env } from '@/lib/env';
import { flagExpiredListings, sendExpiryReminders } from '@/lib/host/expiry';
import { recordMissedEarnings } from '@/lib/host/ledger';
import { reconcileExpiredHolds } from '@/lib/payments';
import { lapseRequests } from '@/lib/requests';
import { purgeExpiredDocuments } from '@/lib/retention';

export const dynamic = 'force-dynamic';

function authorised(request: Request): boolean {
  const secret = env.cronSecret;
  const header = request.headers.get('authorization') ?? '';
  if (!secret || secret.length < 16) return false;
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Scheduled maintenance, called every minute by the Coolify scheduled task
 * (see README). Each step is idempotent and independent, so a failure in one
 * does not stop the others and overlapping runs are safe.
 */
export async function POST(request: Request) {
  if (!authorised(request)) return NextResponse.json({ error: 'unauthorised' }, { status: 401 });

  const run = async <T>(name: string, fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      console.error(`[cron] ${name} failed`, err instanceof Error ? err.message : 'error');
      return { error: true };
    }
  };

  // Requests the host did not answer in time are marked lapsed (and their renter and host told) before the holds are
  // reconciled, so a request is never released as a plain unpaid hold while it still reads as waiting.
  const requests = await run('requests', lapseRequests);
  const holds = await run('holds', reconcileExpiredHolds);
  // Bookings the renter did not finish verifying by the deadline, and bookings whose car's papers ran out before pickup,
  // are cancelled here. They run before the settlement step, so a booking cancelled in this tick is settled in this tick.
  const verification = await run('verification_deadlines', enforceVerificationDeadlines);
  const expiredPapers = await run('expired_papers', cancelForExpiredPapers);
  // A cancellation whose settlement stopped half way is finished here (each money step once: its own key). It runs
  // before the deposit steps, so a deposit it makes due back is returned in this same tick.
  const cancellations = await run('cancellations', settlePendingCancellations);
  // An online deposit nobody is returning (its release was never scheduled, or its refund failed later) gets a
  // release time; a cancelled booking's is due at once, so it is returned in the next step of this same tick.
  const depositCatchUp = await run('deposit_catch_up', scheduleMissedReleases);
  // Deposits due back are refunded before the outbox runs, so their emails go out in this same tick.
  const deposits = await run('deposits', releaseDueDeposits);
  // A return whose host earning failed to record gets it here (once: the earning's key is the booking).
  const earnings = await run('earnings', recordMissedEarnings);
  // Queue the expiry emails before the outbox runs, so they go out in this same tick.
  const reminders = await run('reminders', sendExpiryReminders);
  const expired = await run('expired', flagExpiredListings);
  const emails = await run('emails', () => processOutbox(25));
  // Retention only needs to run occasionally; once an hour is plenty.
  const retention = new Date().getMinutes() === 7 ? await run('retention', purgeExpiredDocuments) : 'skipped';

  return NextResponse.json({ ok: true, requests, holds, verification, expired_papers: expiredPapers, cancellations, deposit_catch_up: depositCatchUp, deposits, earnings, reminders, expired, emails, retention });
}
