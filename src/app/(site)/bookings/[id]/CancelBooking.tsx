'use client';

import { useActionState, useState } from 'react';
import { fmt } from '@/lib/i18n/config';
import { useI18n } from '@/lib/i18n/client';
import { cancelOwnBookingAction, type CancelState } from './actions';

export type CancelPreviewProps = {
  bookingId: string;
  /** The car's rule, one sentence each. */
  rule: string[];
  /** What goes back if the booking is cancelled now, already formatted; a line is left out when it is nothing. */
  rentalRefund: string | null;
  /** The delivery fees, which always come back in full; null when the booking has none. */
  deliveryRefund: string | null;
  serviceFeeRefund: string | null;
  depositRefund: string | null;
  totalRefund: string;
  /** The total in sen, sent back with the form so a refund that changed meanwhile is caught. */
  totalSen: number;
  /** The service fee is not coming back (only a full refund returns it). */
  serviceFeeKept: boolean;
  method: 'card' | 'transfer';
};

/**
 * "Cancel booking": the car's rule, the refund the renter would get right now (each line and the total), and a
 * confirm step before anything happens. The server checks the total shown is still what the rule gives.
 */
export function CancelBooking(props: CancelPreviewProps) {
  const { d } = useI18n();
  const [state, action, pending] = useActionState<CancelState, FormData>(cancelOwnBookingAction, {});
  const [confirming, setConfirming] = useState(false);
  const error = state.error === 'generic' ? d.errors.generic : state.error ? d.cancelOwn[state.error] : null;
  const lines: [string, string | null, string][] = [
    [d.cancelOwn.rentalRefund, props.rentalRefund, 'rental'],
    [d.cancelOwn.deliveryRefund, props.deliveryRefund, 'delivery'],
    [d.cancelOwn.serviceFeeRefund, props.serviceFeeRefund, 'service-fee'],
    [d.cancelOwn.depositRefund, props.depositRefund, 'deposit'],
  ];
  const refunds = props.totalSen > 0;

  return (
    <section id="cancel" className="card scroll-mt-4" aria-labelledby="cancel-title" data-testid="cancel-section">
      <h2 id="cancel-title" className="text-lg font-bold">{d.cancelOwn.title}</h2>
      <h3 className="mt-2 text-sm font-bold">{d.cancelOwn.ruleTitle}</h3>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm leading-relaxed" data-testid="cancel-rule">
        {props.rule.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>

      <h3 className="mt-4 text-sm font-bold">{d.cancelOwn.nowTitle}</h3>
      <dl className="mt-1" data-testid="cancel-refund">
        {lines.map(([label, amount, key]) =>
          amount ? (
            <div key={key} className="row-line">
              <dt>{label}</dt>
              <dd data-testid={`cancel-refund-${key}`}>{amount}</dd>
            </div>
          ) : null,
        )}
        <div className="row-line last:border-b-0">
          <dt><strong>{d.cancelOwn.totalRefund}</strong></dt>
          <dd data-testid="cancel-refund-total"><strong>{props.totalRefund}</strong></dd>
        </div>
      </dl>
      {props.serviceFeeKept && <p className="mt-2 text-sm text-muted">{d.cancelOwn.serviceFeeNote}</p>}
      <p className="mt-2 text-sm text-muted">{refunds ? (props.method === 'card' ? d.cancelOwn.byCard : d.cancelOwn.byTransfer) : d.cancelOwn.noRefund}</p>

      <form action={action} className="mt-4 space-y-3" noValidate>
        <input type="hidden" name="booking_id" value={props.bookingId} />
        <input type="hidden" name="shown_total" value={props.totalSen} />
        {!confirming ? (
          <button type="button" className="btn btn-danger w-full sm:w-auto" onClick={() => setConfirming(true)} data-testid="cancel-start">
            {d.cancelOwn.start}
          </button>
        ) : (
          <div className="space-y-3 rounded-xl border border-line p-4" role="group" aria-labelledby="cancel-confirm-title" data-testid="cancel-confirm-step">
            <p id="cancel-confirm-title" className="font-bold">{d.cancelOwn.confirmTitle}</p>
            <p className="text-sm leading-relaxed">{refunds ? fmt(d.cancelOwn.confirmBody, { amount: props.totalRefund }) : d.cancelOwn.confirmBodyNone}</p>
            <label className="block">
              <span className="field-label">
                {d.cancelOwn.reason} <span className="font-normal text-muted">({d.common.optional})</span>
              </span>
              <textarea className="field-input" name="reason" rows={2} maxLength={1000} />
            </label>
            {error && <p role="alert" className="field-error" data-testid="cancel-error">{error}</p>}
            <div className="flex flex-col gap-3 sm:flex-row-reverse">
              <button type="submit" className="btn btn-danger" disabled={pending} data-testid="cancel-confirm">
                {pending ? d.cancelOwn.cancelling : d.cancelOwn.confirm}
              </button>
              <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => setConfirming(false)}>
                {d.cancelOwn.keep}
              </button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}
