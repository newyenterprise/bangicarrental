import { describe, expect, it } from 'vitest';
import { isLocalSupabaseUrl } from '../../scripts/local-stack.mjs';

describe('local stack guard', () => {
  it('accepts the addresses of a stack on this machine', () => {
    expect(isLocalSupabaseUrl('http://127.0.0.1:54321')).toBe(true);
    expect(isLocalSupabaseUrl('http://localhost:54321')).toBe(true);
  });
  it('rejects a hosted project, an empty value and an address that only looks local', () => {
    expect(isLocalSupabaseUrl('https://abc.supabase.co')).toBe(false);
    expect(isLocalSupabaseUrl('')).toBe(false);
    expect(isLocalSupabaseUrl(undefined)).toBe(false);
    expect(isLocalSupabaseUrl('not a url')).toBe(false);
    expect(isLocalSupabaseUrl('https://localhost.example.com')).toBe(false);
    expect(isLocalSupabaseUrl('https://127.0.0.1.example.com')).toBe(false);
    expect(isLocalSupabaseUrl('https://localhost@abc.supabase.co')).toBe(false);
  });
});
