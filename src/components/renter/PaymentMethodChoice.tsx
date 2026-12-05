'use client';

import { useI18n } from '@/lib/i18n/client';
import type { PaymentProvider } from '@/lib/env';

/** FPX is Billplz, a card is Stripe. FPX comes first and is the one selected, unless it is the one that just failed. */
const ORDER: PaymentProvider[] = ['billplz', 'stripe'];

/**
 * The renter's choice between FPX and card, posted as the field `method`. Shown only when the site takes both; with one
 * there is nothing to choose and nothing is posted (the server uses the one it has). `failed` is the method that could
 * not be started on the last try: the other one is selected, so a second press tries it. `preferred` is the method
 * whose payment is already started: it is selected, so a second press returns to it.
 */
export function PaymentMethodChoice({ methods, failed, preferred }: { methods: PaymentProvider[]; failed?: PaymentProvider; preferred?: PaymentProvider }) {
  const { d } = useI18n();
  const offered = ORDER.filter((method) => methods.includes(method));
  if (offered.length < 2) return null;
  const selected = offered.find((method) => method === preferred) ?? offered.find((method) => method !== failed) ?? offered[0];
  const label = { billplz: d.book.methodFpx, stripe: d.book.methodCard };
  return (
    <fieldset data-testid="payment-methods">
      <legend className="field-label">{d.book.payMethodTitle}</legend>
      <div className="space-y-2">
        {offered.map((method) => (
          <label key={method} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl bg-mist px-3 py-2 text-sm font-semibold">
            <input type="radio" name="method" value={method} defaultChecked={method === selected} className="h-5 w-5 shrink-0 accent-[#195642]" data-testid={`method-${method}`} />
            {label[method]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
