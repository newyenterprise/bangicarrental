import { describe, expect, it } from 'vitest';
import { canMarkNoShow, noShowFrom } from '@/lib/deadlines';

const startsAt = new Date('2031-03-10T02:00:00Z');
const minutesAfter = (m: number) => new Date(startsAt.getTime() + m * 60_000);
const open = { status: 'confirmed', rental_status: 'not_started', starts_at: startsAt.toISOString() } as const;

describe('noShowFrom', () => {
  it('is the pickup time plus the wait', () => {
    expect(noShowFrom(startsAt, 120).toISOString()).toBe('2031-03-10T04:00:00.000Z');
    expect(noShowFrom(startsAt, 0).getTime()).toBe(startsAt.getTime());
  });
});

describe('canMarkNoShow', () => {
  it('is false 119 minutes after pickup and true at 120 with a 120-minute wait', () => {
    expect(canMarkNoShow(open, minutesAfter(119), 120)).toBe(false);
    expect(canMarkNoShow(open, new Date(minutesAfter(120).getTime() - 1), 120)).toBe(false);
    expect(canMarkNoShow(open, minutesAfter(120), 120)).toBe(true);
    expect(canMarkNoShow(open, minutesAfter(600), 120)).toBe(true);
  });

  it('is false before the pickup time, and a wait of zero opens at the pickup time', () => {
    expect(canMarkNoShow(open, minutesAfter(-1), 0)).toBe(false);
    expect(canMarkNoShow(open, minutesAfter(0), 0)).toBe(true);
  });

  it('is false for a booking that was picked up, cancelled, expired or is not confirmed', () => {
    const late = minutesAfter(300);
    expect(canMarkNoShow({ ...open, rental_status: 'picked_up' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, rental_status: 'returned' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, status: 'cancelled' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, status: 'expired' }, late, 120)).toBe(false);
    expect(canMarkNoShow({ ...open, status: 'pending_payment' }, late, 120)).toBe(false);
  });

  it('is false for a pickup time that cannot be read', () => {
    expect(canMarkNoShow({ ...open, starts_at: 'not a date' }, minutesAfter(300), 120)).toBe(false);
  });
});
