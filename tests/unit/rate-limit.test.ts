import { describe, expect, it } from 'vitest';
import { clientKey, takeToken } from '@/lib/rate-limit';

describe('takeToken', () => {
  it('lets 30 requests through in a window and refuses the 31st', () => {
    for (let i = 0; i < 30; i += 1) expect(takeToken('a', 30, 60_000, 1_000)).toBe(true);
    expect(takeToken('a', 30, 60_000, 1_000)).toBe(false);
  });

  it('counts each key on its own', () => {
    for (let i = 0; i < 30; i += 1) takeToken('b', 30, 60_000, 1_000);
    expect(takeToken('b', 30, 60_000, 1_000)).toBe(false);
    expect(takeToken('c', 30, 60_000, 1_000)).toBe(true);
  });

  it('starts a new window once the old one has run out', () => {
    for (let i = 0; i < 31; i += 1) takeToken('d', 30, 60_000, 1_000);
    expect(takeToken('d', 30, 60_000, 60_999)).toBe(false);
    expect(takeToken('d', 30, 60_000, 61_000)).toBe(true);
  });

  it('keeps at most 10 000 keys and drops the oldest', () => {
    takeToken('oldest', 1, 60_000_000, 1);
    expect(takeToken('oldest', 1, 60_000_000, 2)).toBe(false);
    for (let i = 0; i < 10_000; i += 1) takeToken(`k${i}`, 1, 60_000_000, 3);
    // "oldest" was dropped, so it gets a fresh allowance.
    expect(takeToken('oldest', 1, 60_000_000, 4)).toBe(true);
  });
});

describe('clientKey', () => {
  const key = (headers: Record<string, string>) => clientKey(new Headers(headers));

  it('keys on the address Cloudflare saw, whatever x-forwarded-for the client sends', () => {
    expect(key({ 'cf-connecting-ip': '203.0.113.9' })).toBe('203.0.113.9');
    expect(key({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.2.3.4, 203.0.113.9' })).toBe('203.0.113.9');
    expect(key({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '9.9.9.9' })).toBe('203.0.113.9');
    expect(key({ 'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '10.0.0.1' })).toBe('203.0.113.9');
  });

  it('falls back to x-real-ip, then to the last x-forwarded-for hop (the one our own proxy added)', () => {
    expect(key({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4' })).toBe('198.51.100.7');
    expect(key({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8,  198.51.100.8 ' })).toBe('198.51.100.8');
    expect(key({ 'x-forwarded-for': 'spoofed, 198.51.100.8' })).toBe(key({ 'x-forwarded-for': 'other, 198.51.100.8' }));
  });

  it('gives one shared key with no address at all, and never more than 64 characters', () => {
    expect(key({})).toBe('unknown');
    expect(key({ 'cf-connecting-ip': '  ', 'x-forwarded-for': ' , ' })).toBe('unknown');
    expect(key({ 'cf-connecting-ip': 'x'.repeat(100) })).toHaveLength(64);
  });
});
