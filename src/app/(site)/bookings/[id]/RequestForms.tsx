'use client';

import { useActionState } from 'react';
import { useI18n } from '@/lib/i18n/client';
import { submitRequest, type RequestState } from './actions';

/** The renter's request to change the dates. (Cancelling is not a request: see CancelBooking.) */
function DateChangeForm({ bookingId, min, from, to }: { bookingId: string; min: string; from: string; to: string }) {
  const { d } = useI18n();
  const [state, action, pending] = useActionState<RequestState, FormData>(submitRequest, {});
  const error = state.error ? d.request[state.error] : state.generic ? d.errors.generic : null;

  return (
    <details className="rounded-xl border border-line bg-white" data-testid="date-change-form">
      <summary className="flex min-h-12 cursor-pointer items-center px-4 font-bold">{d.bookings.requestChange}</summary>
      <div className="border-t border-line-soft p-4">
        {state.ok ? (
          <p role="status" className="notice font-semibold">{d.request.sent}</p>
        ) : (
          <form action={action} className="space-y-4" noValidate>
            <input type="hidden" name="booking_id" value={bookingId} />
            <p className="text-sm leading-relaxed text-muted">{d.request.changeIntro}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              <label>
                <span className="field-label">{d.request.newPickup}</span>
                <input className="field-input" type="datetime-local" name="from" min={min} step={900} defaultValue={state.values?.from ?? from} required />
              </label>
              <label>
                <span className="field-label">{d.request.newReturn}</span>
                <input className="field-input" type="datetime-local" name="to" min={min} step={900} defaultValue={state.values?.to ?? to} required />
              </label>
            </div>
            <label className="block">
              <span className="field-label">
                {d.request.message}
                <span className="font-normal text-muted"> ({d.common.optional})</span>
              </span>
              <textarea className="field-input" name="message" rows={3} maxLength={1000} defaultValue={state.values?.message ?? ''} />
            </label>
            {error && <p role="alert" className="field-error">{error}</p>}
            <button type="submit" className="btn w-full sm:w-auto" disabled={pending}>
              {pending ? d.request.sending : d.request.send}
            </button>
          </form>
        )}
      </div>
    </details>
  );
}

export function RequestForms(props: { bookingId: string; min: string; from: string; to: string; pendingKinds: string[] }) {
  const { pendingKinds, ...rest } = props;
  return <div className="space-y-3">{!pendingKinds.includes('date_change') && <DateChangeForm {...rest} />}</div>;
}
