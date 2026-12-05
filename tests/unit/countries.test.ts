import { describe, expect, it } from 'vitest';
import { ASEAN_LICENCE_COUNTRIES, COUNTRY_CODES, countryName, countryOptions, permitRequired } from '@/lib/countries';

describe('countries', () => {
  it('lists every assigned ISO 3166-1 alpha-2 code once', () => {
    expect(COUNTRY_CODES).toHaveLength(249);
    expect(new Set(COUNTRY_CODES).size).toBe(249);
    expect(COUNTRY_CODES.every((code) => /^[A-Z]{2}$/.test(code))).toBe(true);
    for (const code of ['MY', 'SG', 'GB', 'JP', 'US', 'TL']) expect(COUNTRY_CODES).toContain(code);
    for (const code of ASEAN_LICENCE_COUNTRIES) expect(COUNTRY_CODES).toContain(code);
  });

  it('needs a permit only for a known licence country outside ASEAN', () => {
    expect(permitRequired('GB')).toBe(true);
    expect(permitRequired('JP')).toBe(true);
    expect(permitRequired('SG')).toBe(false);
    expect(permitRequired('MY')).toBe(false);
    expect(permitRequired(null)).toBe(false);
    expect(permitRequired('XX')).toBe(false);
    expect(permitRequired('')).toBe(false);
  });

  it('names a country in the page language, falling back to the code', () => {
    expect(countryName('JP', 'ms')).not.toBe('JP');
    expect(countryName('JP', 'en')).toBe('Japan');
    expect(countryName('MY', 'en')).toBe('Malaysia');
    expect(countryName('not a code', 'en')).toBe('not a code');
  });

  it('offers Malaysia first, then every country sorted by its name', () => {
    for (const locale of ['ms', 'en'] as const) {
      const options = countryOptions(locale);
      expect(options).toHaveLength(249);
      expect(options[0]).toEqual({ code: 'MY', name: countryName('MY', locale) });
      const rest = options.slice(1).map((o) => o.name);
      expect(rest).toEqual([...rest].sort(new Intl.Collator(locale).compare));
    }
  });
});
