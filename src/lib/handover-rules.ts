import type { Msg } from './admin/form';
import type { Vehicle } from './types';

/** A pickup or a return is confirmed only with at least this many condition photos. */
export const MIN_HANDOVER_PHOTOS = 4;

export type HandoverKind = 'pickup' | 'return';

export const isHandoverKind = (value: unknown): value is HandoverKind => value === 'pickup' || value === 'return';

export function hasEnoughPhotos(count: number): boolean {
  return count >= MIN_HANDOVER_PHOTOS;
}

export type PaperKind = 'road_tax' | 'insurance';

/**
 * The car's papers that ran out before today (a Kuala Lumpur date key, YYYY-MM-DD). A paper whose date
 * is not recorded does not count as expired: the business's own car has none recorded yet.
 */
export function expiredPapers(vehicle: Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'>, todayKey: string): PaperKind[] {
  const expired: PaperKind[] = [];
  if (vehicle.road_tax_expiry && vehicle.road_tax_expiry < todayKey) expired.push('road_tax');
  if (vehicle.insurance_expiry && vehicle.insurance_expiry < todayKey) expired.push('insurance');
  return expired;
}

export type PickupBlocker = 'not_ready' | PaperKind;

/** Everything that stops the keys being handed over today. Empty when the pickup may be confirmed. */
export function pickupBlockers(input: {
  /** Paid, every driver approved and licensed until the return, and the current agreement signed. */
  ready: boolean;
  vehicle: Pick<Vehicle, 'road_tax_expiry' | 'insurance_expiry'>;
  todayKey: string;
}): PickupBlocker[] {
  return [...(input.ready ? [] : (['not_ready'] as const)), ...expiredPapers(input.vehicle, input.todayKey)];
}

/** Why a pickup cannot be confirmed: [Malay, English]. */
export const PICKUP_BLOCKER_MESSAGE: Record<PickupBlocker, Msg> = {
  not_ready: [
    'Belum sedia untuk diambil: bayaran mesti disahkan, semua pemandu diluluskan dan perjanjian semasa ditandatangani.',
    'Not ready for pickup: payment must be confirmed, every driver approved and the current agreement signed.',
  ],
  road_tax: [
    'Cukai jalan kereta ini sudah tamat. Perbaharui dan kemas kini tarikhnya sebelum menyerahkan kereta.',
    "This car's road tax has expired. Renew it and update the date before handing the car over.",
  ],
  insurance: [
    'Insurans kereta ini sudah tamat. Perbaharui dan kemas kini tarikhnya sebelum menyerahkan kereta.',
    "This car's insurance has expired. Renew it and update the date before handing the car over.",
  ],
};

/** Shown when a pickup or return is confirmed with too few photos: [Malay, English]. */
export function photosNeededMessage(count: number): Msg {
  return [
    `Perlu sekurang-kurangnya ${MIN_HANDOVER_PHOTOS} gambar keadaan untuk mengesahkan. Ada ${count} sekarang.`,
    `At least ${MIN_HANDOVER_PHOTOS} condition photos are needed to confirm. There are ${count} now.`,
  ];
}
