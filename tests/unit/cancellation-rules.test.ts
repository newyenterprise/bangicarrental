import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRESETS,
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
