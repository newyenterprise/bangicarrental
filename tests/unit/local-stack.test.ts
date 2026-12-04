import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertLocalOrAllowed, clearNextOutput, isLocalSupabaseUrl, rehearsalEnv } from '../../scripts/local-stack.mjs';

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

describe('rehearsalEnv', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it('turns the dev server’s Turbopack cache off for the run', () => {
    expect(rehearsalEnv({}).DEV_FILESYSTEM_CACHE).toBe('off');
  });

  it('blanks a secret that only the shell or a real env file holds', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_from_the_shell';
    process.env.ONLY_IN_THE_SHELL = 'kept';
    expect(rehearsalEnv({ SUPABASE_URL: 'http://127.0.0.1:54321' }).STRIPE_SECRET_KEY).toBe('');
    expect(rehearsalEnv({}).ONLY_IN_THE_SHELL).toBe('kept');
  });
  it('blanks a name found only in an env file other than .env.example', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rehearsal-env-'));
    try {
      writeFileSync(join(dir, '.env.local'), 'BRAND_NEW_SECRET=production-value\n');
      const files = [join(dir, '.env.local')];
      process.env.BRAND_NEW_SECRET = 'production-value';
      expect(rehearsalEnv({}, files).BRAND_NEW_SECRET).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('lets the rehearsal file win and forces the app address', () => {
    process.env.SUPABASE_URL = 'https://abc.supabase.co';
    process.env.E2E_BASE_URL = 'https://bangicarrental.my';
    process.env.APP_URL = 'https://bangicarrental.my';
    const env = rehearsalEnv({ SUPABASE_URL: 'http://127.0.0.1:54321', APP_URL: 'https://elsewhere.example' });
    expect(env.SUPABASE_URL).toBe('http://127.0.0.1:54321');
    expect(env.E2E_BASE_URL).toBe('http://localhost:3100');
    expect(env.APP_URL).toBe('http://localhost:3100');
  });
});

describe('assertLocalOrAllowed', () => {
  it('lets a local address, or no address, through', () => {
    expect(() => assertLocalOrAllowed('http://127.0.0.1:54321', 'x', {})).not.toThrow();
    expect(() => assertLocalOrAllowed('', 'x', {})).not.toThrow();
  });
  it('refuses a hosted project unless ALLOW_REMOTE_TESTS=1', () => {
    expect(() => assertLocalOrAllowed('https://abc.supabase.co', 'x', {})).toThrow(/abc\.supabase\.co.*not a local address/);
    expect(() => assertLocalOrAllowed('https://abc.supabase.co', 'x', { ALLOW_REMOTE_TESTS: '1' })).not.toThrow();
  });
});

describe('clearNextOutput', () => {
  it('removes the .next folder with everything in it and leaves the rest of the project alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'next-output-'));
    try {
      mkdirSync(join(root, '.next', 'dev', 'cache'), { recursive: true });
      writeFileSync(join(root, '.next', 'dev', 'cache', 'x.sst'), 'cache');
      writeFileSync(join(root, '.next', 'BUILD_ID'), 'build');
      writeFileSync(join(root, 'package.json'), '{}');
      clearNextOutput(root);
      expect(existsSync(join(root, '.next'))).toBe(false);
      expect(existsSync(join(root, 'package.json'))).toBe(true);
      // Nothing there to remove is fine.
      expect(() => clearNextOutput(root)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
