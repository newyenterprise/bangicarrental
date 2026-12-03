import { z } from 'zod';

/**
 * The three money settings and their ranges, which are the checks on app_settings (20261204000100_fees.sql):
 * the renter's service fee and the host commission as percentages of the rental with at most two decimals, and the
 * hours a deposit is held after the return. A change applies only to bookings made afterwards.
 */
export const MONEY_SETTINGS = ['renter_fee_pct', 'host_commission_pct', 'deposit_release_hours'] as const;

// An empty field is refused, not read as 0.
const percent = (max: number) =>
  z
    .string()
    .trim()
    .regex(/^\d{1,2}(\.\d{1,2})?$/)
    .transform(Number)
    .pipe(z.number().min(0).max(max));

export const MoneySettings = z.object({
  renter_fee_pct: percent(30),
  host_commission_pct: percent(50),
  deposit_release_hours: z.string().trim().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(0).max(720)),
});
