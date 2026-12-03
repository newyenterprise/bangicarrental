import type { Quote } from './types';

/**
 * A percentage of an amount in sen, rounded to the nearest sen with a half sen
 * rounding up: the same as round() in the database's quote_vehicle. The rate
 * has at most two decimals, so the sum is done in whole numbers to keep
 * floating-point error out of the halves.
 */
export function pct(amountSen: number, percent: number): number {
  return Math.round((amountSen * Math.round(percent * 100)) / 10000);
}

/** The lines a renter sees for a quote: what they pay online, and in all. */
export function priceBreakdown(q: Quote): { rental: number; serviceFee: number; deposit: number; total: number } {
  return { rental: q.rental_total_sen, serviceFee: q.service_fee_sen, deposit: q.deposit_sen, total: q.total_sen };
}
