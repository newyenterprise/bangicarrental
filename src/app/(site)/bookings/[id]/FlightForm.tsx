'use client';

import { useActionState } from 'react';
import { useI18n } from '@/lib/i18n/client';
import { changeFlightAction, type FlightState } from './actions';

/**
 * The renter corrects the flight of a KLIA pickup, until 2 hours before pickup. The landing time is Kuala Lumpur time.
 * A departing flight is asked for only when the car is returned at KLIA.
 */
export function FlightForm(props: { bookingId: string; flightNumber: string; arrivesAt: string; returnFlightNumber: string; kliaReturn: boolean; max: string }) {
  const { d } = useI18n();
  const [state, action, pending] = useActionState<FlightState, FormData>(changeFlightAction, {});
  const error = state.error ? (state.error === 'generic' ? d.errors.generic : d.places[state.error]) : null;
  const values = state.values ?? { flightNumber: props.flightNumber, flightArrivesAt: props.arrivesAt, returnFlightNumber: props.returnFlightNumber };

  return (
    <details className="mt-3 rounded-xl border border-line bg-white" data-testid="flight-form">
      <summary className="flex min-h-12 cursor-pointer items-center px-4 font-bold">{d.places.changeFlight}</summary>
      <div className="border-t border-line-soft p-4">
        {state.ok && <p role="status" className="notice mb-3 font-semibold">{d.places.saved}</p>}
        {/* Drawn again with the saved values once the page is refreshed. */}
        <form key={`${props.flightNumber}|${props.arrivesAt}|${props.returnFlightNumber}`} action={action} className="space-y-4" noValidate>
          <input type="hidden" name="booking_id" value={props.bookingId} />
          <p className="text-sm leading-relaxed text-muted">{d.places.changeIntro}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <label>
              <span className="field-label">{d.book.flightNumber}</span>
              <input className="field-input uppercase" name="flight_number" autoComplete="off" maxLength={10} defaultValue={values.flightNumber} required />
              <span className="field-hint">{d.book.flightHint}</span>
            </label>
            <label>
              <span className="field-label">{d.book.flightArrives}</span>
              <input className="field-input" type="datetime-local" name="flight_arrives_at" step={300} max={props.max} defaultValue={values.flightArrivesAt} required />
              <span className="field-hint">{d.book.flightArrivesHint}</span>
            </label>
          </div>
          {props.kliaReturn && (
            <label className="block">
              <span className="field-label">{d.book.returnFlight}</span>
              <input className="field-input uppercase" name="return_flight_number" autoComplete="off" maxLength={10} defaultValue={values.returnFlightNumber} />
            </label>
          )}
          {error && <p role="alert" className="field-error">{error}</p>}
          <button type="submit" className="btn w-full sm:w-auto" disabled={pending}>
            {pending ? d.places.saving : d.places.save}
          </button>
        </form>
      </div>
    </details>
  );
}
