import type { Msg } from '../admin/form';
import { formatRM } from '../money';
import type { VehicleModel } from '../types';
import type { RateIssue } from './rules';

type Limits = Pick<VehicleModel, 'min_daily_rate_sen' | 'max_daily_rate_sen' | 'max_deposit_sen'>;

/** The price limits of a car type in one line, for a hint or a list. */
export function limitsText(limits: Limits, L: (ms: string, en: string) => string): string {
  const { min_daily_rate_sen: min, max_daily_rate_sen: max, max_deposit_sen: deposit } = limits;
  const unit = `/ 24 ${L('jam', 'hours')}`;
  const price =
    min === null && max === null
      ? L('Harga harian: tiada had', 'Daily price: no limit')
      : min !== null && max !== null
        ? `${formatRM(min)} – ${formatRM(max)} ${unit}`
        : min !== null
          ? `${L('Dari', 'From')} ${formatRM(min)} ${unit}`
          : `${L('Sehingga', 'Up to')} ${formatRM(max ?? 0)} ${unit}`;
  return `${price} · ${L('Deposit', 'Deposit')} ${deposit === null ? L('tiada had', 'no limit') : `${L('maks', 'up to')} ${formatRM(deposit)}`}`;
}

/** What each price problem means, with the limit that was broken. */
export function rateIssueMessage(issue: RateIssue, limits: Limits): Msg {
  const min = formatRM(limits.min_daily_rate_sen ?? 0);
  const max = formatRM(limits.max_daily_rate_sen ?? 0);
  const deposit = formatRM(limits.max_deposit_sen ?? 0);
  switch (issue) {
    case 'rate_low':
      return [`Harga harian mesti sekurang-kurangnya ${min} untuk jenis kereta ini.`, `The daily price must be at least ${min} for this car type.`];
    case 'rate_high':
      return [`Harga harian tidak boleh melebihi ${max} untuk jenis kereta ini.`, `The daily price cannot be above ${max} for this car type.`];
    case 'deposit_high':
      return [`Deposit tidak boleh melebihi ${deposit} untuk jenis kereta ini.`, `The deposit cannot be above ${deposit} for this car type.`];
  }
}

/**
 * Whether every car type that is shown (preview or bookable) has both a lowest and a highest
 * daily price, so a host cannot list at an unchecked price. Nothing shown means nothing set.
 */
export function limitsComplete(models: Pick<VehicleModel, 'status' | 'min_daily_rate_sen' | 'max_daily_rate_sen'>[]): boolean {
  const shown = models.filter((m) => m.status === 'preview' || m.status === 'bookable');
  return shown.length > 0 && shown.every((m) => m.min_daily_rate_sen !== null && m.max_daily_rate_sen !== null);
}
