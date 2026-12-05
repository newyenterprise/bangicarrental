import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRESETS,
  cancellationOutcome,
  describePolicy,
  presetFieldValues,
  presetsFromFields,
  refundPct,
  validatePresets,
  type CancellationPolicy,
} from '@/lib/cancellation-rules';

const moderate = { preset: 'moderate', tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 } as const;
const strict = {
  preset: 'strict',
  tiers: [
    { hours_before: 168, refund_pct: 100 },
    { hours_before: 72, refund_pct: 50 },
  ],
  after_pct: 0,
} as const;
const start = new Date('2031-01-10T02:00:00Z');
const before = (h: number, extraMs = 0) => new Date(start.getTime() - h * 3600_000 + extraMs);

describe('refundPct', () => {
  it('gives the better tier exactly on a boundary', () => {
    expect(refundPct(moderate, start, before(72))).toBe(100);
    expect(refundPct(moderate, start, before(72, 1000))).toBe(50);
    expect(refundPct(strict, start, before(168))).toBe(100);
    expect(refundPct(strict, start, before(100))).toBe(50);
    expect(refundPct(strict, start, before(71))).toBe(0);
    expect(refundPct(strict, start, new Date(start.getTime() + 1))).toBe(0);
  });

  it('does not depend on the order the tiers are stored in', () => {
    const shuffled: CancellationPolicy = { ...strict, tiers: [...strict.tiers].reverse() };
    expect(refundPct(shuffled, start, before(200))).toBe(100);
    expect(refundPct(shuffled, start, before(100))).toBe(50);
  });

  it('gives the after percentage for a policy with no tiers', () => {
    expect(refundPct({ preset: 'flexible', tiers: [], after_pct: 30 }, start, before(500))).toBe(30);
  });
});

describe('validatePresets', () => {
  it('accepts the defaults and hands back tiers sorted by descending hours', () => {
    expect(validatePresets(DEFAULT_PRESETS)).toEqual(DEFAULT_PRESETS);
    const unsorted = {
      ...DEFAULT_PRESETS,
      strict: { tiers: [...strict.tiers].reverse(), after_pct: 0 },
    };
    expect(validatePresets(unsorted)?.strict.tiers.map((t) => t.hours_before)).toEqual([168, 72]);
  });

  it('rejects presets whose refund grows as pickup gets nearer', () => {
    expect(validatePresets({ flexible: { tiers: [{ hours_before: 24, refund_pct: 50 }], after_pct: 80 }, moderate, strict })).toBeNull();
    const later = { tiers: [{ hours_before: 168, refund_pct: 50 }, { hours_before: 72, refund_pct: 60 }], after_pct: 0 };
    expect(validatePresets({ ...DEFAULT_PRESETS, strict: later })).toBeNull();
  });

  it('rejects out-of-range numbers, repeated hours, a missing preset and anything that is not an object', () => {
    const withStrict = (value: unknown) => ({ ...DEFAULT_PRESETS, strict: value });
    expect(validatePresets(withStrict({ tiers: [{ hours_before: 24, refund_pct: 101 }], after_pct: 0 }))).toBeNull();
    expect(validatePresets(withStrict({ tiers: [{ hours_before: 24, refund_pct: -1 }], after_pct: 0 }))).toBeNull();
    expect(validatePresets(withStrict({ tiers: [{ hours_before: 0, refund_pct: 50 }], after_pct: 0 }))).toBeNull();
    expect(validatePresets(withStrict({ tiers: [{ hours_before: 24, refund_pct: 50 }, { hours_before: 24, refund_pct: 40 }], after_pct: 0 }))).toBeNull();
    expect(validatePresets(withStrict({ tiers: [], after_pct: 120 }))).toBeNull();
    expect(validatePresets({ flexible: DEFAULT_PRESETS.flexible, moderate: DEFAULT_PRESETS.moderate })).toBeNull();
    expect(validatePresets(null)).toBeNull();
    expect(validatePresets('strict')).toBeNull();
  });
});

describe('describePolicy', () => {
  it('says each tier in plain words and always ends with the deposit', () => {
    expect(describePolicy(strict, 'en')).toEqual([
      'Full refund if you cancel 7 days or more before pickup.',
      '50% refund if you cancel 3 days or more before pickup.',
      'No refund if you cancel later than that.',
      'The deposit is always returned.',
    ]);
    expect(describePolicy(moderate, 'ms')).toEqual([
      'Bayaran balik penuh jika anda batalkan 3 hari atau lebih sebelum ambil.',
      'Bayaran balik 50% jika anda batalkan lewat daripada itu.',
      'Deposit sentiasa dipulangkan.',
    ]);
  });

  it('counts hours that are not whole days in hours', () => {
    const flexible = { preset: 'flexible', tiers: [{ hours_before: 24, refund_pct: 100 }, { hours_before: 36, refund_pct: 100 }], after_pct: 0 } as const;
    expect(describePolicy(flexible, 'en')[0]).toBe('Full refund if you cancel 36 hours or more before pickup.');
  });
});

describe('the admin form', () => {
  it('reads the preset fields back into the presets it showed', () => {
    const values = presetFieldValues(DEFAULT_PRESETS);
    expect(presetsFromFields((name) => values[name] ?? '')).toEqual(DEFAULT_PRESETS);
  });

  it('leaves a blank second tier out, and refuses a half-filled one', () => {
    const values = presetFieldValues(DEFAULT_PRESETS);
    expect(values.strict_hours_2).toBe('72');
    expect(values.moderate_hours_2).toBe('');
    expect(presetsFromFields((name) => ({ ...values, moderate_pct_2: '10' })[name] ?? '')).toBeNull();
    expect(presetsFromFields((name) => ({ ...values, flexible_hours_1: 'abc' })[name] ?? '')).toBeNull();
  });
});

describe('cancellationOutcome', () => {
  const base = { policy: moderate, startsAt: start, rentalSen: 24000, serviceFeeSen: 1200, depositSen: 20000, deliverySen: 0, commissionPct: 10, hostIsBusiness: false, penaltySen: 5000 };

  it('refunds everything to a renter who cancels in time', () => {
    expect(cancellationOutcome({ ...base, by: 'renter', now: before(80) })).toMatchObject({ refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, depositRefundSen: 20000, hostEarningSen: 0, hostPenaltySen: 0 });
  });

  it('keeps half for the host, less commission, when the renter cancels late', () => {
    expect(cancellationOutcome({ ...base, by: 'renter', now: before(10) })).toMatchObject({ refundPct: 50, rentalRefundSen: 12000, serviceFeeRefundSen: 0, depositRefundSen: 20000, keptRentalSen: 12000, commissionSen: 1200, hostEarningSen: 10800 });
  });

  it('refunds everything and charges the penalty when the host cancels', () => {
    expect(cancellationOutcome({ ...base, by: 'host', now: before(1) })).toMatchObject({ refundPct: 100, serviceFeeRefundSen: 1200, hostEarningSen: 0, hostPenaltySen: 5000 });
    expect(cancellationOutcome({ ...base, by: 'host', hostIsBusiness: true, now: before(1) }).hostPenaltySen).toBe(0);
  });

  it('treats a no-show as the last tier', () => {
    expect(cancellationOutcome({ ...base, by: 'no_show', now: new Date(start.getTime() + 3 * 3600_000) })).toMatchObject({ refundPct: 50, hostEarningSen: 10800 });
  });

  it('gives full refunds when an admin refunds in full or the papers expired, with the penalty only for the papers', () => {
    expect(cancellationOutcome({ ...base, by: 'admin_full', now: before(1) })).toMatchObject({ refundPct: 100, rentalRefundSen: 24000, serviceFeeRefundSen: 1200, keptRentalSen: 0, hostPenaltySen: 0 });
    expect(cancellationOutcome({ ...base, by: 'expired_papers', now: before(0) })).toMatchObject({ refundPct: 100, hostEarningSen: 0, hostPenaltySen: 5000 });
    expect(cancellationOutcome({ ...base, by: 'expired_papers', hostIsBusiness: true, now: before(0) }).hostPenaltySen).toBe(0);
  });

  it('applies the rule for an admin cancelling under it and for a missed deadline, exactly on the boundary too', () => {
    expect(cancellationOutcome({ ...base, by: 'admin_policy', now: before(72) }).refundPct).toBe(100);
    expect(cancellationOutcome({ ...base, by: 'admin_policy', now: before(72, 1000) }).refundPct).toBe(50);
    expect(cancellationOutcome({ ...base, by: 'deadline', now: before(5) })).toMatchObject({ refundPct: 50, hostPenaltySen: 0 });
  });

  it('rounds each percentage to the nearest sen, a half sen up, at a commission rate with decimals', () => {
    const odd = cancellationOutcome({ ...base, rentalSen: 12345, commissionPct: 12.5, by: 'renter', now: before(10) });
    // 50% of 12345 = 6172.5 -> 6173 back; 6172 kept; 12.5% of 6172 = 771.5 -> 772
    expect(odd).toMatchObject({ rentalRefundSen: 6173, keptRentalSen: 6172, commissionSen: 772, hostEarningSen: 5400 });
  });

  it('gives back both delivery fees with half the rental under Moderate two days ahead, and the host earns the kept half less commission only', () => {
    // A KLIA pickup (RM50) and an address return (RM29.50) on a RM300 rental, cancelled 48 hours before pickup.
    const outcome = cancellationOutcome({ ...base, rentalSen: 30000, deliverySen: 5000 + 2950, by: 'renter', now: before(48) });
    expect(outcome).toEqual({
      by: 'renter', refundPct: 50, rentalRefundSen: 15000, serviceFeeRefundSen: 0, depositRefundSen: 20000, deliveryRefundSen: 7950,
      keptRentalSen: 15000, commissionSen: 1500, hostEarningSen: 13500, hostPenaltySen: 0,
    });
  });

  it('gives back the delivery fees whoever cancels, a no-show and the host included, and never earns them for the host', () => {
    const withDelivery = { ...base, deliverySen: 7950 };
    for (const by of ['renter', 'host', 'admin_policy', 'admin_full', 'no_show', 'deadline', 'expired_papers'] as const) {
      const outcome = cancellationOutcome({ ...withDelivery, by, now: before(1) });
      expect(outcome.deliveryRefundSen, by).toBe(7950);
      expect(outcome.rentalRefundSen + outcome.keptRentalSen, by).toBe(24000);
      expect(outcome.hostEarningSen, by).toBe(outcome.keptRentalSen - outcome.commissionSen);
    }
    expect(cancellationOutcome({ ...withDelivery, by: 'host', now: before(1) })).toMatchObject({ rentalRefundSen: 24000, deliveryRefundSen: 7950, hostEarningSen: 0, hostPenaltySen: 5000 });
  });

  it('is all zeros for a booking that was never paid', () => {
    const unpaid = cancellationOutcome({ ...base, rentalSen: 0, serviceFeeSen: 0, depositSen: 0, deliverySen: 0, penaltySen: 0, by: 'host', now: before(1) });
    expect(unpaid).toMatchObject({ rentalRefundSen: 0, deliveryRefundSen: 0, serviceFeeRefundSen: 0, depositRefundSen: 0, keptRentalSen: 0, commissionSen: 0, hostEarningSen: 0, hostPenaltySen: 0 });
  });
});
