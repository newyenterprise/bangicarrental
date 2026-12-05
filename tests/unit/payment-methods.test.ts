import { describe, expect, it } from 'vitest';
import type { PaymentMode } from '@/lib/env';
import { chooseProviders, configuredMethods, parseMethod } from '@/lib/payment-methods';

const modes = (billplz: PaymentMode, stripe: PaymentMode) => (provider: 'billplz' | 'stripe') => (provider === 'billplz' ? billplz : stripe);

describe('chooseProviders', () => {
  it('tries only the provider the renter chose', () => {
    expect(chooseProviders(['billplz', 'stripe'], 'stripe')).toEqual(['stripe']);
    expect(chooseProviders(['billplz', 'stripe'], 'billplz')).toEqual(['billplz']);
  });

  it('ignores a choice that is not configured', () => {
    expect(chooseProviders(['billplz'], 'stripe')).toEqual(['billplz']);
  });

  it('tries the providers in order, backup last, when nothing was chosen', () => {
    expect(chooseProviders(['stripe', 'billplz'], null)).toEqual(['stripe', 'billplz']);
    expect(chooseProviders(['billplz'], null)).toEqual(['billplz']);
  });

  it('offers nothing when nothing is configured', () => {
    expect(chooseProviders([], 'stripe')).toEqual([]);
  });
});

describe('parseMethod', () => {
  it('reads a provider name and nothing else', () => {
    expect(parseMethod('billplz')).toBe('billplz');
    expect(parseMethod('stripe')).toBe('stripe');
    for (const bad of ['', 'paypal', 'STRIPE', null, undefined, 3]) expect(parseMethod(bad)).toBeNull();
  });
});

describe('configuredMethods', () => {
  it('offers both providers when both are configured in the same mode', () => {
    expect(configuredMethods('billplz', modes('test', 'test'))).toEqual(['billplz', 'stripe']);
    expect(configuredMethods('stripe', modes('live', 'live'))).toEqual(['stripe', 'billplz']);
  });

  it('never offers a provider of the other mode: Billplz live and Stripe test is Billplz only', () => {
    expect(configuredMethods('billplz', modes('live', 'test'))).toEqual(['billplz']);
    expect(configuredMethods('stripe', modes('test', 'live'))).toEqual(['stripe']);
  });

  it('offers only the one that has credentials', () => {
    expect(configuredMethods('billplz', modes('test', 'unconfigured'))).toEqual(['billplz']);
    expect(configuredMethods('stripe', modes('unconfigured', 'test'))).toEqual(['stripe']);
  });

  it('offers nothing when the provider in use has no credentials', () => {
    expect(configuredMethods('billplz', modes('unconfigured', 'unconfigured'))).toEqual([]);
  });
});
