import { otherProvider, type PaymentMode, type PaymentProvider } from './env';

/** A payment method as the form posts it: a provider's name, or nothing (anything else is not a choice). */
export function parseMethod(value: unknown): PaymentProvider | null {
  return value === 'billplz' || value === 'stripe' ? value : null;
}

/**
 * The providers a renter may pick between: the one in use, then the other when it has credentials in the same mode
 * (a test payment must not confirm a real booking, or the reverse). With one the renter has no choice to make.
 */
export function configuredMethods(provider: PaymentProvider, modeOf: (provider: PaymentProvider) => PaymentMode): PaymentProvider[] {
  const mode = modeOf(provider);
  if (mode === 'unconfigured') return [];
  const other = otherProvider(provider);
  return modeOf(other) === mode ? [provider, other] : [provider];
}

/**
 * The providers to try for a payment, in order. A choice the site offers is the only one tried: a provider the renter
 * picked that fails is reported, never swapped for the other. With no valid choice, every provider in order (the
 * backup is tried when the first cannot create the payment).
 */
export function chooseProviders(methods: PaymentProvider[], chosen: PaymentProvider | null): PaymentProvider[] {
  return chosen && methods.includes(chosen) ? [chosen] : methods;
}
