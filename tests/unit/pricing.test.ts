import { describe, expect, it } from 'vitest';
import { pct, priceBreakdown } from '@/lib/pricing';
import type { Quote } from '@/lib/types';

describe('pct', () => {
  it('rounds to the nearest sen, a half sen up, as the database does', () => {
    expect(pct(12345, 5)).toBe(617); // 617.25
    expect(pct(12350, 5)).toBe(618); // 617.5
    expect(pct(24000, 10)).toBe(2400);
  });

  it('gives nothing for 0%', () => {
    expect(pct(12345, 0)).toBe(0);
  });

  it('handles a percentage with two decimals without floating-point drift', () => {
    expect(pct(10000, 2.5)).toBe(250);
    expect(pct(100, 12.5)).toBe(13); // 12.5
    expect(pct(1, 50)).toBe(1); // 0.5
  });
});

describe('priceBreakdown', () => {
  it('shows the rental, the service fee, the deposit and the total the renter pays', () => {
    const q = {
      rental_total_sen: 24000,
      service_fee_pct: 5,
      service_fee_sen: 1200,
      commission_pct: 10,
      commission_sen: 2400,
      host_earnings_sen: 21600,
      deposit_sen: 20000,
      deposit_online: true,
      total_sen: 45200,
    } as Quote;
    expect(priceBreakdown(q)).toEqual({ rental: 24000, serviceFee: 1200, deposit: 20000, total: 45200 });
  });
});
