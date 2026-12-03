'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ensureAgreementCurrent } from '@/lib/agreements';
import { audit } from '@/lib/audit';
import { MAX_BOOKING_DRIVERS } from '@/lib/drivers';
import { enqueueEmail } from '@/lib/email/outbox';
import { UUID, getOwnedBooking } from '@/lib/renter/data';
import { createServiceClient } from '@/lib/supabase/server';
import { parseKlLocal } from '@/lib/time';

/**
 * Chooses who drives on a booking: 1 to MAX_BOOKING_DRIVERS of the renter's own
 * drivers. The account holder is always included and is the main driver. Refused
 * once the car has been picked up. Drivers who are not approved yet keep the
 * booking from being ready until they are; a change to the drivers of a booking
 * whose drivers are all approved asks the renter to sign a new agreement.
 */
export async function setBookingDrivers(bookingId: string, driverIds: string[]): Promise<void> {
  const owned = await getOwnedBooking(bookingId);
  if (!owned) redirect('/bookings');
  const { user, booking } = owned;
  const page = `/bookings/${booking.id}`;
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') redirect(`${page}?drivers=closed#drivers`);

  const wanted = [...new Set((Array.isArray(driverIds) ? driverIds : []).map(String))];
  if (wanted.length > MAX_BOOKING_DRIVERS + 1 || !wanted.every((id) => UUID.test(id))) redirect(`${page}?drivers=invalid#drivers`);

  const db = createServiceClient();
  // The main driver: the account holder, or (for an account without one) the booking's current main driver.
  const [{ data: self }, { data: current }] = await Promise.all([
    db.from('drivers').select('id').eq('owner_id', user.id).eq('is_self', true).maybeSingle(),
    db.from('booking_drivers').select('driver_id, is_primary').eq('booking_id', booking.id),
  ]);
  const primaryId: string | undefined = self?.id ?? current?.find((l) => l.is_primary)?.driver_id;
  if (!primaryId) redirect(`${page}?drivers=invalid#drivers`);
  const chosen = [primaryId, ...wanted.filter((id) => id !== primaryId)];
  if (chosen.length > MAX_BOOKING_DRIVERS) redirect(`${page}?drivers=invalid#drivers`);

  // Every driver must belong to this account.
  const { data: mine } = await db.from('drivers').select('id').eq('owner_id', user.id).in('id', chosen);
  if ((mine ?? []).length !== chosen.length) redirect(`${page}?drivers=invalid#drivers`);

  const before = new Set((current ?? []).map((l) => l.driver_id as string));
  const removed = [...before].filter((id) => !chosen.includes(id));
  const added = chosen.filter((id) => !before.has(id));
  const primaryChanged = !(current ?? []).some((l) => l.driver_id === primaryId && l.is_primary);
  if (removed.length || added.length || primaryChanged) {
    if (removed.length) await db.from('booking_drivers').delete().eq('booking_id', booking.id).in('driver_id', removed);
    // Only one main driver per booking: clear the flag before setting it on the new one.
    await db.from('booking_drivers').update({ is_primary: false }).eq('booking_id', booking.id).neq('driver_id', primaryId);
    const { error } = await db
      .from('booking_drivers')
      .upsert(chosen.map((id) => ({ booking_id: booking.id, driver_id: id, is_primary: id === primaryId })), { onConflict: 'booking_id,driver_id' });
    if (error) redirect(`${page}?drivers=invalid#drivers`);
    await audit({ actor: user, action: 'booking.drivers_changed', bookingId: booking.id, entityType: 'booking', entityId: booking.id, metadata: { added: added.length, removed: removed.length } });
    // A changed driver list is a material change: a new agreement version when everyone is approved.
    await ensureAgreementCurrent(booking.id, user);
  }
  revalidatePath(page);
  redirect(`${page}?drivers=saved#drivers`);
}

export type RequestState = {
  ok?: boolean;
  /** Key in d.request */
  error?: 'errDates' | 'errPending' | 'errMessage';
  generic?: boolean;
  values?: { message: string; from: string; to: string };
};

/**
 * A renter request is only a message to the owner. It never changes the
 * booking dates, the unit's occupancy or any money; an admin decision does.
 */
export async function submitRequest(_prev: RequestState, form: FormData): Promise<RequestState> {
  const kind = form.get('kind') === 'date_change' ? 'date_change' : 'cancellation';
  const values = {
    message: String(form.get('message') ?? '').trim().slice(0, 1000),
    from: String(form.get('from') ?? ''),
    to: String(form.get('to') ?? ''),
  };
  const owned = await getOwnedBooking(String(form.get('booking_id') ?? ''));
  if (!owned) return { generic: true, values };
  const { user, booking } = owned;
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') return { generic: true, values };

  let start: Date | null = null;
  let end: Date | null = null;
  if (kind === 'date_change') {
    start = parseKlLocal(values.from);
    end = parseKlLocal(values.to);
    if (!start || !end || start.getTime() <= Date.now() || end <= start) return { error: 'errDates', values };
  } else if (values.message.length < 3) {
    return { error: 'errMessage', values };
  }

  const db = createServiceClient();
  const { data, error } = await db
    .from('booking_requests')
    .insert({
      booking_id: booking.id,
      kind,
      requested_starts_at: start?.toISOString() ?? null,
      requested_ends_at: end?.toISOString() ?? null,
      message: values.message,
      created_by: user.id,
    })
    .select('id')
    .single();
  if (error || !data) return error?.code === '23505' ? { error: 'errPending', values } : { generic: true, values };

  await enqueueEmail({ dedupeKey: `request_received:${data.id}`, to: 'admin', locale: 'ms', template: 'admin_request_received', bookingId: booking.id, data: { kind } });
  await audit({ actor: user, action: 'request.created', bookingId: booking.id, entityType: 'booking_request', entityId: data.id, metadata: { kind } });
  revalidatePath(`/bookings/${booking.id}`);
  return { ok: true };
}
