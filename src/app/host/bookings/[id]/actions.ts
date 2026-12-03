'use server';

import { INVALID_INPUT, echo, str, type FormState } from '@/lib/admin/form';
import { HANDOVER_FORBIDDEN, confirmHandover, readingsFromForm, refuseHandover, saveHandoverReadings, type HandoverActor } from '@/lib/handover';
import { isHandoverKind } from '@/lib/handover-rules';
import { assertHost } from '@/lib/host/auth';
import { getHostBooking } from '@/lib/host/data';

/**
 * The signed-in approved host, when the booking is one of theirs (read through the host_bookings view, so a
 * booking of anyone else's car is simply not found). The shared handover functions check it again.
 */
async function hostFor(bookingId: string): Promise<HandoverActor | null> {
  try {
    const { user } = await assertHost();
    return (await getHostBooking(bookingId)) ? { user, role: 'host' } : null;
  } catch {
    return null;
  }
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
