'use client';

import { useActionState } from 'react';
import { PaymentMethodChoice } from '@/components/renter/PaymentMethodChoice';
import type { PaymentProvider } from '@/lib/env';
import { fmt } from '@/lib/i18n/config';
import { useI18n } from '@/lib/i18n/client';
import { payRequestAction, type PayState } from './actions';

/** "Pay now" on a request the host accepted: the server starts (or reopens) the checkout and sends the renter to it. */
export function PayRequest({ bookingId, amount, methods }: { bookingId: string; amount: string; methods: PaymentProvider[] }) {
  const { d } = useI18n();
  const [state, action, pending] = useActionState<PayState, FormData>(payRequestAction, {});
  const error =
    state.error === 'payClosed' || state.error === 'notPayable'
      ? d.bookingRequest[state.error]
      : state.error === 'METHOD_UNAVAILABLE' || state.error === 'CHECKOUT_OPEN'
        ? fmt(d.errors[state.error], { method: state.method === 'billplz' ? d.book.methodFpxShort : d.book.methodCardShort })
        : state.error
          ? d.errors[state.error]
          : null;
  return (
    <form action={action} className="mt-4" data-testid="pay-request">
      <input type="hidden" name="booking_id" value={bookingId} />
      <div className="mb-3">
        <PaymentMethodChoice methods={methods} failed={state.error === 'METHOD_UNAVAILABLE' ? state.method : undefined} preferred={state.error === 'CHECKOUT_OPEN' ? state.method : undefined} />
      </div>
      {error && (
        <p role="alert" className="notice notice-danger mb-3 text-sm font-semibold">
          {error}
        </p>
      )}
      <button type="submit" className="btn w-full sm:w-auto" disabled={pending}>
        {pending ? d.book.paying : `${d.bookingRequest.payNow} · ${amount}`}
      </button>
    </form>
  );
}
