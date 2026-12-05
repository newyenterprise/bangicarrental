import { describe, expect, it } from 'vitest';
import { depositStatusKey, pct, priceBreakdown } from '@/lib/pricing';
import { en } from '@/lib/i18n/en';
import { ms } from '@/lib/i18n/ms';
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
    expect(priceBreakdown(q)).toEqual({ rental: 24000, serviceFee: 1200, delivery: 0, deposit: 20000, total: 45200 });
  });

  it('shows the delivery fees of a trip as their own line, already in the total', () => {
    const q = {
      rental_total_sen: 24000,
      service_fee_sen: 1200,
      deposit_sen: 20000,
      pickup_fee_sen: 5000,
      return_fee_sen: 2950,
      delivery_fee_sen: 7950,
      total_sen: 53150,
    } as Quote;
    expect(priceBreakdown(q)).toEqual({ rental: 24000, serviceFee: 1200, delivery: 7950, deposit: 20000, total: 53150 });
  });
});

describe('depositStatusKey', () => {
  it('does not say a deposit paid online is payable at pickup, before or after the payment', () => {
    expect(depositStatusKey('due', true)).toBe('depositPaidWithBooking');
    expect(depositStatusKey('collected', true)).toBe('depositHeld');
  });

  it('keeps the pickup wording for a booking made before the deposit was paid online', () => {
    expect(depositStatusKey('due', false)).toBe('depositDue');
    expect(depositStatusKey('collected', false)).toBe('depositCollected');
  });

  it('does not depend on how the deposit was taken once it is settled or not required', () => {
    for (const online of [true, false]) {
      expect(depositStatusKey('settled', online)).toBe('depositSettled');
      expect(depositStatusKey('not_required', online)).toBe('depositNotRequired');
    }
  });

  it('has a sentence in both languages for every key, and the online ones never mention pickup', () => {
    for (const status of ['due', 'collected', 'settled', 'not_required'] as const) {
      for (const online of [true, false]) {
        const key = depositStatusKey(status, online);
        expect(en.bookings[key], `${key} en`).toBeTruthy();
        expect(ms.bookings[key], `${key} ms`).toBeTruthy();
      }
    }
    expect(en.bookings.depositPaidWithBooking).toBe('Paid with the booking');
    expect(ms.bookings.depositPaidWithBooking).toBe('Dibayar bersama tempahan');
    expect(en.bookings.depositPaidWithBooking).not.toMatch(/collect|pickup/i);
    expect(ms.bookings.depositPaidWithBooking).not.toMatch(/ambil/i);
  });
});
