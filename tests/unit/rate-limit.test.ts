import { describe, expect, it } from 'vitest';
import { takeToken } from '@/lib/rate-limit';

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
