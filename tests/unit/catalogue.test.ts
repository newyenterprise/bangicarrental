import { describe, expect, it } from 'vitest';
import { KNOWN_CODES, errorCode } from '@/lib/catalogue';
import { en } from '@/lib/i18n/en';
import { ms } from '@/lib/i18n/ms';

describe('booking error codes', () => {
  it('has a visible message in both languages for every code the booking functions can raise', () => {
    for (const dict of [ms, en]) {
      const messages = dict.errors as Record<string, string>;
      for (const code of KNOWN_CODES) expect(messages[code], code).toBeTruthy();
    }
  });

  it('knows the codes of the per-car functions and no longer the per-model one', () => {
    for (const code of ['VEHICLE_NOT_BOOKABLE', 'COMMUNITY_CLOSED', 'OWN_VEHICLE', 'DOCS_EXPIRE']) expect(KNOWN_CODES).toContain(code);
    expect(KNOWN_CODES).not.toContain('MODEL_NOT_BOOKABLE');
  });

  it('reads the code out of a database error message and falls back to generic', () => {
    expect(errorCode('OWN_VEHICLE')).toBe('OWN_VEHICLE');
    expect(errorCode('P0001: DOCS_EXPIRE')).toBe('DOCS_EXPIRE');
    expect(errorCode('something else')).toBe('generic');
    expect(errorCode(undefined)).toBe('generic');
  });
});
