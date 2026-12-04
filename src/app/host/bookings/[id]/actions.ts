'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { INVALID_INPUT, GENERIC_ERROR, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { cancelBooking, previewCancellation } from '@/lib/cancellation';
import { decideDateChange } from '@/lib/date-change';
import { enqueueEmail } from '@/lib/email/outbox';
import { HANDOVER_FORBIDDEN, confirmHandover, readingsFromForm, refuseHandover, saveHandoverReadings, settleUnattended, type HandoverActor } from '@/lib/handover';
import { isHandoverKind } from '@/lib/handover-rules';
import { assertHost, type HostSession } from '@/lib/host/auth';
import { getHostBooking } from '@/lib/host/data';
import { answerRequest } from '@/lib/requests';
import { HOST_CANCEL_REASON_MAX, HOST_CANCEL_REASON_MIN, hostCancellationFlag, hostCancellationWindowStart } from '@/lib/host/rules';
import { UUID } from '@/lib/renter/data';
import { getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import { klDateKey } from '@/lib/time';
import type { HostBooking } from '@/lib/types';

/**
 * The signed-in approved host and the booking, when it is one of theirs (read through the host_bookings view, so a
 * booking of anyone else's car is simply not found).
 */
async function ownBooking(bookingId: string): Promise<(HostSession & { booking: HostBooking }) | null> {
  try {
    const session = await assertHost();
    const found = await getHostBooking(bookingId);
    return found ? { ...session, booking: found.booking } : null;
  } catch {
    return null;
  }
}

/** For the shared handover functions, which check it again. */
async function hostFor(bookingId: string): Promise<HandoverActor | null> {
  const own = await ownBooking(bookingId);
  return own ? { user: own.user, role: 'host' } : null;
}

export async function saveHostHandoverAction(_prev: FormState, form: FormData): Promise<FormState> {
  const values = echo(form);
  const bookingId = str(form, 'booking_id');
  const kind = form.get('kind');
  if (!isHandoverKind(kind)) return { error: INVALID_INPUT, values };
  const actor = await hostFor(bookingId);
  if (!actor) return { error: HANDOVER_FORBIDDEN };
  const result = await saveHandoverReadings(readingsFromForm(form, bookingId, kind), actor);
  return result.error ? { ...result, values } : result;
}

export async function confirmHostHandoverAction(_prev: FormState, form: FormData): Promise<FormState> {
  const bookingId = str(form, 'booking_id');
  const kind = form.get('kind');
  if (!isHandoverKind(kind)) return { error: INVALID_INPUT };
  const actor = await hostFor(bookingId);
  if (!actor) return { error: HANDOVER_FORBIDDEN };
  return confirmHandover({ bookingId, kind }, actor);
}

/** "Cannot hand over": recorded once, before pickup; the admin decides what happens next. */
export async function refuseHostHandoverAction(_prev: FormState, form: FormData): Promise<FormState> {
  const values = echo(form);
  const bookingId = str(form, 'booking_id');
  const actor = await hostFor(bookingId);
  if (!actor) return { error: HANDOVER_FORBIDDEN };
  const result = await refuseHandover({ bookingId, note: str(form, 'note') }, actor);
  return result.error ? { ...result, values } : result;
}

const CANCEL_CLOSED: Msg = ['Tempahan ini tidak lagi boleh dibatalkan.', 'This booking can no longer be cancelled.'];
const CANCEL_REASON: Msg = [
  `Tulis sebab pembatalan: sekurang-kurangnya ${HOST_CANCEL_REASON_MIN} dan paling banyak ${HOST_CANCEL_REASON_MAX} aksara.`,
  `Write the reason for cancelling: at least ${HOST_CANCEL_REASON_MIN} and at most ${HOST_CANCEL_REASON_MAX} characters.`,
];
const CANCEL_CHANGED: Msg = [
  'Jumlah telah berubah sejak halaman ini dipaparkan. Muat semula halaman, semak jumlah baharu dan cuba lagi.',
  'The amounts changed since this page was shown. Reload the page, check the new amounts and try again.',
];

/**
 * A host cancelling confirmed bookings as often as the settings say within their window is flagged: the admin is
 * emailed, once per host per day. A failure here is logged and never touches the cancellation that was made.
 */
async function flagRepeatCancellations(hostId: string, now: Date): Promise<void> {
  try {
    const settings = await getSettings();
    const db = createServiceClient();
    const { data, error } = await db
      .from('bookings')
      .select('cancelled_at')
      .eq('host_id', hostId)
      .eq('cancelled_by', 'host')
      .gt('cancelled_at', hostCancellationWindowStart(now, settings.host_cancel_flag_days).toISOString());
    if (error) throw new Error(error.code ?? error.message);
    const cancelledAt = (data ?? []).flatMap((row) => (row.cancelled_at ? [new Date(row.cancelled_at as string)] : []));
    if (!hostCancellationFlag(cancelledAt, now, settings.host_cancel_flag_count, settings.host_cancel_flag_days)) return;
    const { data: host } = await db.from('hosts').select('display_name, legal_name').eq('id', hostId).maybeSingle();
    await enqueueEmail({
      dedupeKey: `admin_host_cancellations:${hostId}:${klDateKey(now)}`,
      to: 'admin',
      locale: 'ms',
      template: 'admin_host_cancellations',
      data: { host_id: hostId, name: host?.display_name || host?.legal_name || '-', count: cancelledAt.length, days: settings.host_cancel_flag_days },
    });
  } catch (err) {
    console.error('[host cancellation] flag not worked out', hostId, err instanceof Error ? err.message : 'error');
  }
}

/**
 * A host cancels a confirmed booking on their own car, before pickup. The renter is refunded in full and the host is
 * charged the penalty in the settings; both are shown on the page first, and sent back with the form: when either is
 * no longer what the cancellation would cost, nothing is cancelled and the host looks again. The reason (at least
 * 10 characters) goes in the audit log, to the admin, and to the renter's email as the owner's note. Cancelling is
 * left to cancelBooking: the outcome, the penalty and the refunds are worked out and settled there.
 */
export async function cancelAsHostAction(_prev: FormState, form: FormData): Promise<FormState> {
  const values = echo(form);
  const own = await ownBooking(str(form, 'booking_id'));
  if (!own) return { error: HANDOVER_FORBIDDEN };
  const { user, host, booking } = own;
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') return { error: CANCEL_CLOSED };

  const reason = str(form, 'reason');
  if (reason.length < HOST_CANCEL_REASON_MIN || reason.length > HOST_CANCEL_REASON_MAX) return { error: CANCEL_REASON, values };

  const preview = await previewCancellation(booking.id, 'host');
  if (!preview.ok) return { error: preview.code === 'failed' ? GENERIC_ERROR : CANCEL_CLOSED, values };
  if (str(form, 'shown_penalty') !== String(preview.outcome.hostPenaltySen) || str(form, 'shown_refund') !== String(preview.refunds.totalSen)) {
    revalidatePath(`/host/bookings/${booking.id}`);
    return { error: CANCEL_CHANGED, values };
  }

  const result = await cancelBooking({ bookingId: booking.id, by: 'host', reason, actor: user });
  if (!result.ok) return { error: result.code === 'failed' ? GENERIC_ERROR : CANCEL_CLOSED, values };

  await audit({
    actor: user,
    action: 'host.booking_cancelled',
    bookingId: booking.id,
    entityType: 'booking',
    entityId: booking.id,
    metadata: { host_id: host.id, reason, penalty_sen: result.outcome.hostPenaltySen, refund_sen: result.refunds.totalSen },
  });
  await flagRepeatCancellations(host.id, new Date());

  revalidatePath(`/host/bookings/${booking.id}`);
  revalidatePath('/host/bookings');
  revalidatePath('/host/earnings');
  revalidatePath(`/bookings/${booking.id}`);
  revalidatePath('/admin');
  redirect(`/host/bookings/${booking.id}?cancelled=1`);
}

/**
 * A host marks the renter a no-show: allowed only once the wait after the pickup time has passed and only if the host has
 * not refused the handover (that waits for the admin). The amounts shown on the page (what the renter is refunded and what
 * the host earns) come back with the form; when either has changed nothing is cancelled. The rule is the car's last tier,
 * worked out and settled by cancelBooking.
 */
export async function markNoShowAction(_prev: FormState, form: FormData): Promise<FormState> {
  const bookingId = str(form, 'booking_id');
  const own = await ownBooking(bookingId);
  if (!own) return { error: HANDOVER_FORBIDDEN };
  const result = await settleUnattended(
    { bookingId: own.booking.id, by: 'no_show', shown: { refund: str(form, 'shown_refund'), earning: str(form, 'shown_earning') } },
    { user: own.user, role: 'host' },
  );
  if (!result.ok) return { error: result.error };
  revalidatePath('/host/bookings');
  redirect(`/host/bookings/${own.booking.id}?cancelled=no_show`);
}

/**
 * The host accepts or declines a request on their own car (found through the host_bookings view). respond_to_request
 * checks again that this user is the car's approved host and writes the audit entry.
 */
export async function answerHostRequestAction(_prev: FormState, form: FormData): Promise<FormState> {
  const answer = str(form, 'answer');
  if (answer !== 'accept' && answer !== 'decline') return { error: INVALID_INPUT };
  const own = await ownBooking(str(form, 'booking_id'));
  if (!own) return { error: HANDOVER_FORBIDDEN };
  return answerRequest(own.booking.id, answer === 'accept', own.user);
}

/**
 * The car's host (or an admin) approves or declines a renter's request to move a confirmed booking to dates of the same
 * length. The host is found through the host_bookings view, so a booking of anyone else's car is not theirs to decide.
 * Approving runs the same conflict check, move and agreement as the admin's decision; declining needs a reason of 10 to
 * 500 characters, which the renter reads in the outcome email. decideDateChange checks the rest again.
 */
export async function decideDateChangeAction(_prev: FormState, form: FormData): Promise<FormState> {
  const values = echo(form);
  const decision = str(form, 'decision');
  const bookingId = str(form, 'booking_id');
  const requestId = str(form, 'request_id');
  if ((decision !== 'approved' && decision !== 'declined') || !UUID.test(bookingId) || !UUID.test(requestId)) return { error: INVALID_INPUT, values };

  let actor: SessionUser | null = null;
  let by: 'host' | 'admin' = 'host';
  const own = await ownBooking(bookingId);
  if (own) {
    actor = own.user;
  } else {
    try {
      actor = await assertAdmin();
      by = 'admin';
    } catch {
      actor = null;
    }
  }
  if (!actor) return { error: HANDOVER_FORBIDDEN };

  const result = await decideDateChange({ bookingId, requestId, decision, reason: str(form, 'reason'), actor, by });
  return result.error ? { ...result, values } : result;
}
