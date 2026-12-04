import 'server-only';
import { z } from 'zod';
import { getSessionUser, type SessionUser } from './auth';
import { isLocale, type Locale } from './i18n/config';
import { parseKlLocal } from './time';

/** What the booking form gets back from the server when it cannot go on. */
export type CheckoutState = {
  /** Field name -> error key in the dictionary (d.errors[key]). */
  fieldErrors?: Partial<Record<'name' | 'email' | 'phone' | 'agree', string>>;
  /** Form-level error key in the dictionary. */
  error?: string;
  /** Echoed back so the fields keep what was typed after a failed submit. */
  values?: { name: string; email: string; phone: string };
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
  start: Date;
  end: Date;
  locale: Locale;
  values: NonNullable<CheckoutState['values']>;
};

/**
 * What every booking asks of the renter, whether it is paid at once or sent as a request: a signed-in account (the
 * booking is made for it and its verified email), a name and a phone number, agreement to the terms shown, and a car
 * and a period. Only the car, the dates and the contact details are read; price and availability come from the server.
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

  const start = parseKlLocal(String(form.get('from') ?? ''));
  const end = parseKlLocal(String(form.get('to') ?? ''));
  const vehicleId = String(form.get('vehicle_id') ?? '');
  if (!start || !end || !/^[0-9a-f-]{36}$/i.test(vehicleId)) return { ok: false, state: { error: 'INVALID_PERIOD', values } };
  const localeInput = form.get('locale');
  const locale = isLocale(localeInput) ? localeInput : 'ms';
  return { ok: true, input: { user, name: parsed.data.name, phone: parsed.data.phone, vehicleId, start, end, locale, values } };
}
