'use server';

import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { bookTrip, readBookingForm, type CheckoutState } from '@/lib/booking-form';
import { chooseProviders } from '@/lib/payment-methods';
import { createCheckout, reconcileExpiredHolds } from '@/lib/payments';
import { sendRequest } from '@/lib/requests';
import { getLaunchStatus, getSettings, localized } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Starts checkout: validates on the server, secures a hold on one specific
 * car for the chosen places, then sends the visitor to the payment page. Nothing
 * from the browser is trusted for price or availability; only the car, the dates,
 * the places and the contact details are read, and the hold is refused
 * (PRICE_CHANGED, with the new total) if the price is not the one the renter saw.
 */
export async function startCheckout(_prev: CheckoutState, form: FormData): Promise<CheckoutState> {
  const read = await readBookingForm(form);
  if (!read.ok) return read.state;
  const { user, values, name, phone, start, end, locale } = read.input;

  const launch = await getLaunchStatus();
  if (launch.paymentMode === 'unconfigured') return { error: 'PAYMENT_UNAVAILABLE', values };
  if (!launch.bookingsOpen) return { error: 'BOOKINGS_CLOSED', values };

  // Free any cars whose unpaid hold has run out before trying to take one.
  try {
    await reconcileExpiredHolds();
  } catch {
    // Not fatal: a stale hold only makes the car look busy for longer.
  }

  const db = createServiceClient();
  const settings = await getSettings();
  const held = await bookTrip(read.input, 'instant', localized(settings, 'cancellation_terms', locale));
  if (!held.ok) return held.state;
  const { booked: result, trip } = held;
  // Remember the latest name and phone for next time.
  await db.from('profiles').update({ full_name: name, phone }).eq('id', user.id);

  const checkoutInput = {
    booking: {
      id: result.booking_id,
      reference: result.reference,
      customer_email: user.email,
      rental_total_sen: result.quote.rental_total_sen,
      service_fee_sen: result.quote.service_fee_sen,
      deposit_sen: result.quote.deposit_sen,
      deposit_online: result.quote.deposit_online,
      pickup_fee_sen: result.quote.pickup_fee_sen,
      return_fee_sen: result.quote.return_fee_sen,
      total_sen: result.quote.total_sen,
      days: result.quote.days,
      starts_at: start.toISOString(),
      ends_at: end.toISOString(),
    },
    customerName: name,
    modelName: result.quote.model_name,
    locale,
    holdMinutes: result.hold_minutes,
  };
  // The provider the renter picked, and only that one; with no choice, the primary and then the backup (only ever one
  // in the same test/live mode). A picked provider that fails is told to the renter, never swapped for the other.
  const providers = chooseProviders(launch.methods, read.input.method);
  let checkoutUrl: string | null = null;
  let usedProvider = launch.provider;
  for (const provider of providers) {
    if (checkoutUrl) continue;
    try {
      checkoutUrl = await createCheckout(provider, checkoutInput);
      usedProvider = provider;
    } catch (err) {
      console.error(`[checkout] ${provider} could not create the payment`, err instanceof Error ? err.message.slice(0, 80) : 'error');
    }
  }
  if (!checkoutUrl) {
    await db.rpc('release_booking_hold', { p_booking_id: result.booking_id, p_payment_status: 'failed' });
    // With another method to pick, say which one failed.
    if (providers.length === 1 && launch.methods.length > 1) return { error: 'METHOD_UNAVAILABLE', method: providers[0], values };
    return { error: 'PAYMENT_UNAVAILABLE', values };
  }

  await audit({
    action: 'booking.hold_created',
    bookingId: result.booking_id,
    entityType: 'booking',
    entityId: result.booking_id,
    metadata: {
      provider: usedProvider,
      rental_total_sen: result.quote.rental_total_sen,
      service_fee_sen: result.quote.service_fee_sen,
      deposit_sen: result.quote.deposit_sen,
      delivery_fee_sen: result.quote.delivery_fee_sen,
      total_sen: result.quote.total_sen,
      // The kinds of place only: a renter's address never goes into the audit log.
      pickup_place: trip.pickup.place,
      return_place: trip.return.place,
    },
  });
  redirect(checkoutUrl);
}

/**
 * Sends a request for a car that takes bookings by request: the same form and checks as a checkout, with no payment.
 * The host answers; the renter pays only after the host accepts (see lib/requests.ts).
 */
export async function requestBooking(_prev: CheckoutState, form: FormData): Promise<CheckoutState> {
  return sendRequest(form);
}
