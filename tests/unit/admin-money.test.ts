import { describe, expect, it } from 'vitest';
import { klMonthRange, platformIncomeSen } from '@/lib/admin/income';
import { MoneySettings } from '@/lib/admin/money-settings';

const ok = { renter_fee_pct: '5', host_commission_pct: '10', deposit_release_hours: '48' };

describe('money settings form', () => {
  it('reads the defaults as numbers', () => {
    expect(MoneySettings.parse(ok)).toEqual({ renter_fee_pct: 5, host_commission_pct: 10, deposit_release_hours: 48 });
  });

  it('accepts the ends of each range and two decimals', () => {
    expect(MoneySettings.parse({ renter_fee_pct: '0', host_commission_pct: '50', deposit_release_hours: '720' })).toEqual({ renter_fee_pct: 0, host_commission_pct: 50, deposit_release_hours: 720 });
    expect(MoneySettings.parse({ renter_fee_pct: '30', host_commission_pct: '7.25', deposit_release_hours: '0' })).toEqual({ renter_fee_pct: 30, host_commission_pct: 7.25, deposit_release_hours: 0 });
  });

  it('refuses a value outside the range of the database check', () => {
    expect(MoneySettings.safeParse({ ...ok, renter_fee_pct: '30.01' }).success).toBe(false);
    expect(MoneySettings.safeParse({ ...ok, renter_fee_pct: '31' }).success).toBe(false);
    expect(MoneySettings.safeParse({ ...ok, host_commission_pct: '50.5' }).success).toBe(false);
    expect(MoneySettings.safeParse({ ...ok, host_commission_pct: '51' }).success).toBe(false);
    expect(MoneySettings.safeParse({ ...ok, deposit_release_hours: '721' }).success).toBe(false);
  });

  it('refuses an empty field, a negative number, a third decimal and an hour with a fraction', () => {
    for (const bad of [{ renter_fee_pct: '' }, { renter_fee_pct: '-1' }, { host_commission_pct: '10.123' }, { host_commission_pct: 'abc' }, { deposit_release_hours: '' }, { deposit_release_hours: '1.5' }, { deposit_release_hours: '-2' }]) {
      expect(MoneySettings.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('platform income', () => {
  it('counts the service fee and the commission of each booking', () => {
    expect(platformIncomeSen([])).toBe(0);
    expect(platformIncomeSen([{ service_fee_sen: 3500, commission_sen: 7000 }, { service_fee_sen: 1000, commission_sen: 0 }, { service_fee_sen: 0, commission_sen: 0 }])).toBe(11500);
  });

  it('takes the month in Kuala Lumpur time, not UTC', () => {
    // 1 December 00:30 in Kuala Lumpur is still 30 November in UTC.
    const { from, to } = klMonthRange(new Date('2026-11-30T16:30:00Z'));
    expect(from.toISOString()).toBe('2026-11-30T16:00:00.000Z');
    expect(to.toISOString()).toBe('2026-12-31T16:00:00.000Z');
    // 1 January 01:00 in Kuala Lumpur: the December month ends there.
    const dec = klMonthRange(new Date('2026-12-15T04:00:00Z'));
    expect(dec.to.toISOString()).toBe('2026-12-31T16:00:00.000Z');
    const jan = klMonthRange(new Date('2026-12-31T17:00:00Z'));
    expect(jan.from.toISOString()).toBe('2026-12-31T16:00:00.000Z');
    expect(jan.to.toISOString()).toBe('2027-01-31T16:00:00.000Z');
  });
});
