'use client';

import { useActionState } from 'react';
import { fmt } from '@/lib/i18n/config';
import { useI18n } from '@/lib/i18n/client';
import { formatRM } from '@/lib/money';
import type { CheckoutState } from '@/lib/booking-form';
import type { PaymentProvider } from '@/lib/env';
import { PaymentMethodChoice } from '@/components/renter/PaymentMethodChoice';
import { requestBooking, startCheckout } from './actions';

/**
 * Contact details + consent. Errors come back as dictionary keys, so they
 * re-render in the right language if the visitor switches mid-form, and what
 * they typed stays in place. On a car that takes requests the form sends a
 * request instead of starting a payment; the page decides which from the quote.
 * The places go with it as the page's query values, and the total shown: the
 * server prices the places again and refuses a different total (PRICE_CHANGED).
 */
export function CheckoutForm({
  vehicleId,
  from,
  to,
  trip,
  expectedTotalSen,
  reloadHref,
  maxKm,
  amountLabel,
  holdMinutes,
  mode,
  responseHours,
  paymentHours,
  leadTimeHours,
  maxDays,
  methods,
  accountEmail,
  defaultName,
  defaultPhone,
}: {
  vehicleId: string;
  from: string;
  to: string;
  /** The places as the page's query values (pickup, return, place ids, flights). */
  trip: Record<string, string>;
  /** The total shown on the page, in sen. */
  expectedTotalSen: number;
  /** The page again, to see a changed price. */
  reloadHref: string;
  /** How far the car delivers, for the "too far" message. */
  maxKm: number;
  amountLabel: string;
  holdMinutes: number;
  mode: 'instant' | 'request';
  responseHours: number;
  paymentHours: number;
  leadTimeHours: number;
  maxDays: number;
  /** The payment methods on offer (FPX, card); a choice is shown when there are two. */
  methods: PaymentProvider[];
  accountEmail: string;
  defaultName: string;
  defaultPhone: string;
}) {
  const { d, locale } = useI18n();
  const byRequest = mode === 'request';
  const [state, action, pending] = useActionState<CheckoutState, FormData>(byRequest ? requestBooking : startCheckout, {});
  const fieldError = (name: 'name' | 'email' | 'phone' | 'agree') => {
    const key = state.fieldErrors?.[name];
    return key ? d.errors[key as 'name' | 'email' | 'phone' | 'agree'] : null;
  };
  const priceChanged = state.error === 'PRICE_CHANGED';
  const formError = state.error
    ? priceChanged && state.newTotalSen !== undefined
      ? fmt(d.book.priceChangedTo, { amount: formatRM(state.newTotalSen) })
      : state.error === 'METHOD_UNAVAILABLE' && state.method
        ? fmt(d.errors.METHOD_UNAVAILABLE, { method: state.method === 'billplz' ? d.book.methodFpxShort : d.book.methodCardShort })
        : fmt((d.errors as Record<string, string>)[state.error] ?? d.errors.generic, { hours: leadTimeHours, days: maxDays, max: maxKm, ...state.errorParams })
    : null;

  return (
    <form action={action} className="space-y-4" noValidate>
      <input type="hidden" name="vehicle_id" value={vehicleId} />
      <input type="hidden" name="from" value={from} />
      <input type="hidden" name="to" value={to} />
      <input type="hidden" name="locale" value={locale} />
      {Object.entries(trip).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <input type="hidden" name="expected_total" value={expectedTotalSen} />

      <div>
        <label className="field-label" htmlFor="name">{d.book.name}</label>
        <input id="name" name="name" defaultValue={state.values?.name ?? defaultName} className="field-input" autoComplete="name" required aria-invalid={!!fieldError('name')} aria-describedby={fieldError('name') ? 'name-error' : undefined} />
        {fieldError('name') && <p id="name-error" className="field-error">{fieldError('name')}</p>}
      </div>
      <div className="rounded-xl bg-mist px-3 py-2 text-sm">
        {d.book.accountEmail} <strong className="break-all" data-testid="account-email">{accountEmail}</strong>
      </div>
      <div>
        <label className="field-label" htmlFor="phone">{d.book.phone}</label>
        <input id="phone" name="phone" defaultValue={state.values?.phone ?? defaultPhone} type="tel" inputMode="tel" className="field-input" autoComplete="tel" required aria-invalid={!!fieldError('phone')} aria-describedby="phone-hint" />
        {fieldError('phone') ? <p className="field-error">{fieldError('phone')}</p> : <p id="phone-hint" className="field-hint">{d.book.phoneHint}</p>}
      </div>

      {!byRequest && <PaymentMethodChoice methods={methods} failed={state.error === 'METHOD_UNAVAILABLE' ? state.method : undefined} />}

      <div>
        <label className="flex min-h-11 cursor-pointer items-start gap-3">
          <input type="checkbox" name="agree" className="mt-1 h-5 w-5 shrink-0 accent-[#195642]" aria-invalid={!!fieldError('agree')} />
          <span className="text-sm leading-snug">{d.book.agree}</span>
        </label>
        {fieldError('agree') && <p className="field-error">{fieldError('agree')}</p>}
      </div>

      {formError && (
        <div role="alert" className="notice notice-danger font-semibold">
          <p data-testid={priceChanged ? 'price-changed' : undefined}>{formError}</p>
          {/* A full load, so the page prices the places again and the form carries the new total. */}
          {priceChanged && (
            <a href={reloadHref} className="btn btn-secondary mt-3 w-full">
              {d.book.seeNewPrice}
            </a>
          )}
        </div>
      )}

      {byRequest ? (
        <>
          <button type="submit" className="btn w-full" disabled={pending} data-testid="send-request">
            {pending ? d.bookingRequest.sending : d.bookingRequest.sendButton}
          </button>
          <p className="field-hint text-center" data-testid="request-note">
            {fmt(d.bookingRequest.note, { answer: responseHours, pay: paymentHours })}
          </p>
        </>
      ) : (
        <>
          <button type="submit" className="btn w-full" disabled={pending}>
            {pending ? d.book.paying : fmt(d.book.payButton, { amount: amountLabel })}
          </button>
          <p className="field-hint text-center">
            {fmt(d.book.holdNote, { minutes: holdMinutes })} {d.book.securePayment}
          </p>
        </>
      )}
    </form>
  );
}
