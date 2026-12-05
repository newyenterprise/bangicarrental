'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ensureAgreementCurrent } from '@/lib/agreements';
import { audit } from '@/lib/audit';
import { cancelBooking, hostLocale, previewCancellation } from '@/lib/cancellation';
import { renterMayCancel } from '@/lib/cancellation-rules';
import { sameRentalDays } from '@/lib/date-change-rules';
import { getSessionUser } from '@/lib/auth';
import { MAX_BOOKING_DRIVERS } from '@/lib/drivers';
import type { PaymentProvider } from '@/lib/env';
import { enqueueEmail } from '@/lib/email/outbox';
import { updateFlight, type FlightResult } from '@/lib/flights';
import { parseMethod } from '@/lib/payment-methods';
import { UUID, getOwnedBooking } from '@/lib/renter/data';
import { PayRefused, payForAcceptedRequest } from '@/lib/requests';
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
  error?: 'errDates' | 'errPending' | 'errLength';
  generic?: boolean;
  values?: { message: string; from: string; to: string };
};

/**
 * A renter's date-change request is only a message to the car's host. It never changes the booking dates, the car's
 * occupancy or any money; the host's decision does. The new period must have the same number of rental days as the
 * booking has now (checked here and again when the host or an admin approves); for another length the renter cancels
 * and books again. (A renter cancels on their own: cancelOwnBookingAction.)
 */
export async function submitRequest(_prev: RequestState, form: FormData): Promise<RequestState> {
  const values = {
    message: String(form.get('message') ?? '').trim().slice(0, 1000),
    from: String(form.get('from') ?? ''),
    to: String(form.get('to') ?? ''),
  };
  const owned = await getOwnedBooking(String(form.get('booking_id') ?? ''));
  if (!owned) return { generic: true, values };
  const { user, booking } = owned;
  if (booking.status !== 'confirmed' || booking.rental_status !== 'not_started') return { generic: true, values };

  const start = parseKlLocal(values.from);
  const end = parseKlLocal(values.to);
  if (!start || !end || start.getTime() <= Date.now() || end <= start) return { error: 'errDates', values };
  if (!sameRentalDays(new Date(booking.starts_at), new Date(booking.ends_at), start, end)) return { error: 'errLength', values };

  const db = createServiceClient();
  const { data, error } = await db
    .from('booking_requests')
    .insert({
      booking_id: booking.id,
      kind: 'date_change',
      requested_starts_at: start.toISOString(),
      requested_ends_at: end.toISOString(),
      message: values.message,
      created_by: user.id,
    })
    .select('id')
    .single();
  if (error || !data) return error?.code === '23505' ? { error: 'errPending', values } : { generic: true, values };

  // The host decides, so the host is told (the business's own cars resolve to the admin address); the admin is not.
  await enqueueEmail({
    dedupeKey: `date_change_requested:${data.id}`,
    to: 'host',
    locale: await hostLocale(booking.host_id),
    template: 'host_date_change_requested',
    bookingId: booking.id,
    data: { old_starts_at: booking.starts_at, old_ends_at: booking.ends_at, new_starts_at: start.toISOString(), new_ends_at: end.toISOString() },
  });
  await audit({ actor: user, action: 'request.created', bookingId: booking.id, entityType: 'booking_request', entityId: data.id, metadata: { kind: 'date_change' } });
  revalidatePath(`/bookings/${booking.id}`);
  return { ok: true };
}

/** The reason on a cancellation the renter gave none for; the admin and the host see it. */
const DEFAULT_CANCEL_REASON = 'Dibatalkan oleh penyewa / Cancelled by the renter';

export type CancelState = {
  /** Key in d.cancelOwn, or 'generic' for d.errors.generic. */
  error?: 'errChanged' | 'errClosed' | 'generic';
};

/**
 * A renter cancels their own booking, under the car's rule. Only their own booking, only while it is confirmed and
 * not picked up, and only one made under the cancellation rules (renterMayCancel). The refund the page showed is sent
 * back with the form; when it is no longer what the rule gives (a tier boundary passed, or a refund was made meanwhile)
 * nothing is cancelled and the renter looks again.
 */
export async function cancelOwnBookingAction(_prev: CancelState, form: FormData): Promise<CancelState> {
  const owned = await getOwnedBooking(String(form.get('booking_id') ?? ''));
  if (!owned) return { error: 'errClosed' };
  const { user, booking } = owned;
  // Confirmed, not picked up, and made under the cancellation rules: one made before them is the admin's to cancel.
  if (!renterMayCancel(booking)) return { error: 'errClosed' };

  const preview = await previewCancellation(booking.id, 'renter');
  if (!preview.ok) return { error: preview.code === 'failed' ? 'generic' : 'errClosed' };
  const shown = String(form.get('shown_total') ?? '');
  if (shown !== String(preview.refunds.totalSen)) {
    // The page is drawn again with the amounts that now apply.
    revalidatePath(`/bookings/${booking.id}`);
    return { error: 'errChanged' };
  }

  const reason = String(form.get('reason') ?? '').trim().slice(0, 1000) || DEFAULT_CANCEL_REASON;
  const result = await cancelBooking({ bookingId: booking.id, by: 'renter', reason, actor: user });
  if (!result.ok) return { error: result.code === 'failed' ? 'generic' : 'errClosed' };

  const page = `/bookings/${booking.id}`;
  revalidatePath(page);
  revalidatePath('/bookings');
  revalidatePath('/admin');
  redirect(`${page}?cancelled=1`);
}

/** Error keys of the "Pay now" form: d.bookingRequest[...] or d.errors[...]. */
export type PayState = {
  error?: 'payClosed' | 'notPayable' | 'PAYMENT_UNAVAILABLE' | 'METHOD_UNAVAILABLE' | 'CHECKOUT_OPEN' | 'SIGN_IN_REQUIRED';
  /** With METHOD_UNAVAILABLE: the method that could not be started. With CHECKOUT_OPEN: the method already started. */
  method?: PaymentProvider;
};

/**
 * "Pay now" on an accepted request: sends the renter to the checkout for this booking (an open one is reused). Only
 * the renter's own accepted request, while its payment window is open; payForAcceptedRequest checks it all. The
 * payment method (FPX or card) is the one the renter picked, when both are on offer.
 */
export async function payRequestAction(_prev: PayState, form: FormData): Promise<PayState> {
  const user = await getSessionUser();
  if (!user) return { error: 'SIGN_IN_REQUIRED' };
  const bookingId = String(form.get('booking_id') ?? '');
  let url: string;
  try {
    url = await payForAcceptedRequest(bookingId, user, parseMethod(form.get('method')));
  } catch (err) {
    const code = err instanceof PayRefused ? err.code : 'PAYMENT_UNAVAILABLE';
    // A payment was already made or is on its way: the status page shows where it stands.
    if (code === 'PAYMENT_STARTED') redirect(`/book/status?b=${bookingId}`);
    revalidatePath(`/bookings/${bookingId}`);
    if (code === 'PAY_WINDOW_CLOSED') return { error: 'payClosed' };
    if ((code === 'METHOD_UNAVAILABLE' || code === 'CHECKOUT_OPEN') && err instanceof PayRefused) return { error: code, method: err.method };
    if (code === 'NOT_FOUND' || code === 'NOT_PAYABLE') return { error: 'notPayable' };
    return { error: 'PAYMENT_UNAVAILABLE' };
  }
  redirect(url);
}

/** The flight form's answer: saved, or the reason it was refused (a key in d.places). */
export type FlightState = {
  ok?: boolean;
  error?: Exclude<FlightResult, 'updated'> | 'generic';
  values?: { flightNumber: string; flightArrivesAt: string; returnFlightNumber: string };
};

/**
 * The renter corrects the flight of a KLIA pickup (updateFlight checks whose booking it is, that it is still open
 * and more than 2 hours from pickup, and the flight itself). The landing time is a datetime-local value in Kuala
 * Lumpur time.
 */
export async function changeFlightAction(_prev: FlightState, form: FormData): Promise<FlightState> {
  const values = {
    flightNumber: String(form.get('flight_number') ?? '').slice(0, 20),
    flightArrivesAt: String(form.get('flight_arrives_at') ?? '').slice(0, 20),
    returnFlightNumber: String(form.get('return_flight_number') ?? '').slice(0, 20),
  };
  const user = await getSessionUser();
  if (!user) return { error: 'not_allowed', values };
  const bookingId = String(form.get('booking_id') ?? '');
  if (!UUID.test(bookingId)) return { error: 'not_allowed', values };
  let result: FlightResult;
  try {
    result = await updateFlight(bookingId, user, values);
  } catch {
    return { error: 'generic', values };
  }
  if (result !== 'updated') return { error: result, values };
  revalidatePath(`/bookings/${bookingId}`);
  return { ok: true };
}
