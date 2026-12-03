import { describe, expect, it } from 'vitest';
import {
  MIN_HANDOVER_PHOTOS,
  PICKUP_BLOCKER_MESSAGE,
  expiredPapers,
  hasEnoughPhotos,
  isHandoverKind,
  photosNeededMessage,
  pickupBlockers,
} from '@/lib/handover-rules';

const papers = (road_tax_expiry: string | null, insurance_expiry: string | null) => ({ road_tax_expiry, insurance_expiry });

describe('handover rules', () => {
  it('needs four photos to confirm', () => {
    expect(MIN_HANDOVER_PHOTOS).toBe(4);
    expect(hasEnoughPhotos(0)).toBe(false);
    expect(hasEnoughPhotos(3)).toBe(false);
    expect(hasEnoughPhotos(4)).toBe(true);
    expect(hasEnoughPhotos(9)).toBe(true);
  });

  it('says how many photos there are and how many are needed, in both languages', () => {
    const [bm, en] = photosNeededMessage(3);
    expect(bm).toContain('4');
    expect(bm).toContain('3');
    expect(en).toContain('At least 4');
    expect(en).toContain('There are 3 now');
  });

  it('counts a paper as expired only from the day after its expiry date', () => {
    expect(expiredPapers(papers('2026-12-03', '2026-12-03'), '2026-12-03')).toEqual([]);
    expect(expiredPapers(papers('2026-12-02', '2027-01-01'), '2026-12-03')).toEqual(['road_tax']);
    expect(expiredPapers(papers('2027-01-01', '2026-11-30'), '2026-12-03')).toEqual(['insurance']);
    expect(expiredPapers(papers('2025-01-01', '2025-01-01'), '2026-12-03')).toEqual(['road_tax', 'insurance']);
  });

  it('does not block on a paper whose date is not recorded', () => {
    expect(expiredPapers(papers(null, null), '2026-12-03')).toEqual([]);
    expect(pickupBlockers({ ready: true, vehicle: papers(null, null), todayKey: '2026-12-03' })).toEqual([]);
  });

  it('lists every reason a pickup cannot be confirmed, each with its own message', () => {
    expect(pickupBlockers({ ready: false, vehicle: papers('2026-01-01', '2026-01-01'), todayKey: '2026-12-03' })).toEqual(['not_ready', 'road_tax', 'insurance']);
    expect(pickupBlockers({ ready: true, vehicle: papers('2027-01-01', '2026-12-02'), todayKey: '2026-12-03' })).toEqual(['insurance']);
    const messages = Object.values(PICKUP_BLOCKER_MESSAGE);
    expect(new Set(messages.map(([bm]) => bm)).size).toBe(messages.length);
    expect(new Set(messages.map(([, en]) => en)).size).toBe(messages.length);
    expect(PICKUP_BLOCKER_MESSAGE.road_tax[1]).toMatch(/road tax/);
    expect(PICKUP_BLOCKER_MESSAGE.insurance[0]).toMatch(/Insurans/);
  });

  it('knows the two handover kinds', () => {
    expect(isHandoverKind('pickup')).toBe(true);
    expect(isHandoverKind('return')).toBe(true);
    expect(isHandoverKind('swap')).toBe(false);
    expect(isHandoverKind(null)).toBe(false);
  });
});
