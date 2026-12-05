import 'server-only';
import { z } from 'zod';
import { getSessionUser, type SessionUser } from './auth';
import { errorCode, getQuote } from './catalogue';
import type { PaymentProvider } from './env';
import { isLocale, type Locale } from './i18n/config';
import { parseMethod } from './payment-methods';
import { createServiceClient } from './supabase/server';
import { parseKlLocal } from './time';
import { TRIP_PARAMS, farthestKm, readTripParams, resolveTripFor, type TripInput } from './trip';
import type { Trip } from './trip-rules';

/** What the booking form gets back from the server when it cannot go on. */
export type CheckoutState = {
  /** Field name -> error key in the dictionary (d.errors[key]). */
  fieldErrors?: Partial<Record<'name' | 'email' | 'phone' | 'agree', string>>;
  /** Form-level error key in the dictionary. */
  error?: string;
  /** Echoed back so the fields keep what was typed after a failed submit. */
  values?: { name: string; email: string; phone: string };
  /** With PRICE_CHANGED: the total the server works out now, when it could. */
  newTotalSen?: number;
  /** Numbers the error's message names (TOO_FAR: the road distance in km). */
  errorParams?: Record<string, number>;
  /** With METHOD_UNAVAILABLE: the payment method the renter chose, which could not be started. */
  method?: PaymentProvider;
};

const Contact = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().regex(/^\+?\d[\d\s-]{7,17}$/),
});

export type BookingFormInput = {
  user: SessionUser;
  name: string;
  phone: string;
  vehicleId: string;
  /** The period as the renter chose it (datetime-local values in Kuala Lumpur time), and as moments. */
  from: string;
  to: string;
  start: Date;
  end: Date;
  locale: Locale;
  /** The places chosen on the book page, posted under the page's query names. */
  trip: TripInput;
  /** The total the renter was shown, in sen: the booking is refused if the server's differs. */
  expectedTotalSen: number;
  /** The payment method the renter picked (FPX or card), or null when none was offered or the value is not one. */
  method: PaymentProvider | null;
  values: NonNullable<CheckoutState['values']>;
};

/**
 * What every booking asks of the renter, whether it is paid at once or sent as a request: a signed-in account (the
 * booking is made for it and its verified email), a name and a phone number, agreement to the terms shown, a car, a
 * period, the places and the total they were shown. Only the car, the dates, the places and the contact details are
 * read; price and availability come from the server, which refuses a total other than the one shown.
 */
export async function readBookingForm(form: FormData): Promise<{ ok: true; input: BookingFormInput } | { ok: false; state: CheckoutState }> {
  const fieldErrors: CheckoutState['fieldErrors'] = {};
  const user = await getSessionUser();
  const values = {
    name: String(form.get('name') ?? '').slice(0, 120),
    email: user?.email ?? '',
    phone: String(form.get('phone') ?? '').slice(0, 20),
  };
  if (!user) return { ok: false, state: { error: 'SIGN_IN_REQUIRED', values } };
  const parsed = Contact.safeParse({ name: form.get('name'), phone: form.get('phone') });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) fieldErrors[issue.path[0] as 'name' | 'phone'] = String(issue.path[0]);
  }
  if (form.get('agree') !== 'on') fieldErrors.agree = 'agree';
  if (!parsed.success || Object.keys(fieldErrors).length > 0) return { ok: false, state: { fieldErrors, values } };

  const from = String(form.get('from') ?? '');
  const to = String(form.get('to') ?? '');
  const start = parseKlLocal(from);
  const end = parseKlLocal(to);
  const vehicleId = String(form.get('vehicle_id') ?? '');
  if (!start || !end || !/^[0-9a-f-]{36}$/i.test(vehicleId)) return { ok: false, state: { error: 'INVALID_PERIOD', values } };
  // Without the total shown there is nothing to hold the price to: the page must be loaded again.
  const expected = String(form.get('expected_total') ?? '');
  if (!/^\d{1,9}$/.test(expected)) return { ok: false, state: { error: 'PRICE_CHANGED', values } };
  const trip = readTripParams(Object.fromEntries(TRIP_PARAMS.map((name) => [name, typeof form.get(name) === 'string' ? (form.get(name) as string) : undefined])));
  const localeInput = form.get('locale');
  const locale = isLocale(localeInput) ? localeInput : 'ms';
  return {
    ok: true,
    input: { user, name: parsed.data.name, phone: parsed.data.phone, vehicleId, from, to, start, end, locale, trip, expectedTotalSen: Number(expected), method: parseMethod(form.get('method')), values },
  };
}

/** What book_vehicle gives back (see supabase/migrations/20261206000200_trip_booking.sql). */
export type Booked = {
  booking_id: string;
  reference: string;
  hold_minutes: number;
  quote: {
    model_name: string;
    days: number;
    rental_total_sen: number;
    service_fee_sen: number;
    deposit_sen: number;
    deposit_online: boolean;
    pickup_fee_sen: number;
    return_fee_sen: number;
    delivery_fee_sen: number;
    total_sen: number;
  };
};

/**
 * Holds the car for the renter's trip, at once (`instant`, paid next) or as a request the host answers. The places
 * are resolved again on the server (an address is looked up again), and book_vehicle refuses a total other than the
 * one the renter was shown: then the state carries PRICE_CHANGED and the total the server works out now, and nothing
 * is held. The caller has read the form and checked that bookings are open.
 */
export async function bookTrip(
  input: BookingFormInput,
  mode: 'instant' | 'request',
  cancellationTerms: string,
): Promise<{ ok: true; booked: Booked; trip: Trip } | { ok: false; state: CheckoutState }> {
  const { user, values, name, phone, vehicleId, from, to, start, end, locale } = input;
  const resolved = await resolveTripFor(vehicleId, input.trip);
  if ('code' in resolved) return { ok: false, state: { error: resolved.code, values } };
  const { trip } = resolved;

  const { data, error } = await createServiceClient().rpc('book_vehicle', {
    p_vehicle_id: vehicleId,
    p_starts_at: start.toISOString(),
    p_ends_at: end.toISOString(),
    p_name: name,
    p_email: user.email,
    p_phone: phone,
    p_locale: locale,
    p_renter_id: user.id,
    p_cancellation_terms: cancellationTerms,
    p_mode: mode,
    p_trip: trip,
    p_expected_total_sen: input.expectedTotalSen,
  });
  if (error || !data) {
    const code = errorCode(error?.message);
    if (code === 'PRICE_CHANGED') {
      const now = await getQuote(vehicleId, { from, to, start, end }, user.id, trip);
      return { ok: false, state: { error: code, values, ...(now.ok ? { newTotalSen: now.quote.total_sen } : {}) } };
    }
    if (code === 'TOO_FAR') return { ok: false, state: { error: code, values, errorParams: { km: farthestKm(trip) } } };
    return { ok: false, state: { error: code, values } };
  }
  return { ok: true, booked: data as Booked, trip };
}
