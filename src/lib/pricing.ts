import type { DepositStatus, Quote } from './types';

/**
 * A percentage of an amount in sen, rounded to the nearest sen with a half sen
 * rounding up: the same as round() in the database's quote_vehicle. The rate
 * has at most two decimals, so the sum is done in whole numbers to keep
 * floating-point error out of the halves.
 */
export function pct(amountSen: number, percent: number): number {
  return Math.round((amountSen * Math.round(percent * 100)) / 10000);
}

/** The lines a renter sees for a quote: what they pay online, and in all. The delivery fees are already in the total. */
export function priceBreakdown(q: Quote): { rental: number; serviceFee: number; delivery: number; deposit: number; total: number } {
  return { rental: q.rental_total_sen, serviceFee: q.service_fee_sen, delivery: q.delivery_fee_sen ?? 0, deposit: q.deposit_sen, total: q.total_sen };
}

/**
 * Which line says where a booking's deposit stands. A deposit paid online is part of the booking's
 * payment (so before the payment it is not "payable at pickup") and is held, not received, afterwards;
 * a booking made before that took the deposit in person.
 */
export function depositStatusKey(
  status: DepositStatus,
  depositOnline: boolean,
): 'depositDue' | 'depositPaidWithBooking' | 'depositCollected' | 'depositHeld' | 'depositSettled' | 'depositNotRequired' {
  switch (status) {
    case 'due':
      return depositOnline ? 'depositPaidWithBooking' : 'depositDue';
    case 'collected':
      return depositOnline ? 'depositHeld' : 'depositCollected';
    case 'settled':
      return 'depositSettled';
    case 'not_required':
      return 'depositNotRequired';
  }
}
