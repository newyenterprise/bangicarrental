import type { Locale } from './i18n/config';
import { pct as percentOf } from './pricing';

/**
 * Cancellation presets. A car has one of three rules; the numbers behind each come from the settings, and a booking
 * keeps a copy of the rule it was quoted under (bookings.cancellation_policy).
 *
 * A rule is a list of tiers and a percentage for everything after them. A tier gives its refund percentage while at
 * least `hours_before` hours remain before pickup. The deposit is never part of this: it is always returned.
 */
export const PRESET_NAMES = ['flexible', 'moderate', 'strict'] as const;
export type CancellationPresetName = (typeof PRESET_NAMES)[number];

export type CancellationTier = { hours_before: number; refund_pct: number };
export type CancellationPolicy = { preset: CancellationPresetName; tiers: CancellationTier[]; after_pct: number };
export type CancellationPresets = Record<CancellationPresetName, { tiers: CancellationTier[]; after_pct: number }>;

/** What the functions below read: a policy they never change, so a constant one is accepted too. */
type PolicyInput = Readonly<Omit<CancellationPolicy, 'tiers'>> & { readonly tiers: readonly Readonly<CancellationTier>[] };

/** What the settings start with (the column default of app_settings.cancellation_presets). */
export const DEFAULT_PRESETS: CancellationPresets = {
  flexible: { tiers: [{ hours_before: 24, refund_pct: 100 }], after_pct: 0 },
  moderate: { tiers: [{ hours_before: 72, refund_pct: 100 }], after_pct: 50 },
  strict: {
    tiers: [
      { hours_before: 168, refund_pct: 100 },
      { hours_before: 72, refund_pct: 50 },
    ],
    after_pct: 0,
  },
};

/** The most tiers a preset has: the admin form has this many rows for each. */
export const MAX_TIERS = 2;
/** Longest notice a tier may ask for: 30 days. */
export const MAX_TIER_HOURS = 720;

const HOUR_MS = 3600_000;

/** Largest notice first, whatever order the tiers were stored in. */
const byNotice = (tiers: readonly CancellationTier[]) => [...tiers].sort((a, b) => b.hours_before - a.hours_before);

/**
 * The refund percentage for a cancellation made at `now` for a rental starting at `startsAt`: that of the first tier
 * (largest notice first) whose boundary has not passed, the tier being met exactly on its boundary; else `after_pct`.
 */
export function refundPct(policy: PolicyInput, startsAt: Date, now: Date): number {
  const remaining = startsAt.getTime() - now.getTime();
  const tier = byNotice(policy.tiers).find((t) => remaining >= t.hours_before * HOUR_MS);
  return tier ? tier.refund_pct : policy.after_pct;
}

function notice(hours: number, locale: Locale): string {
  const days = hours % 24 === 0;
  const n = days ? hours / 24 : hours;
  if (locale === 'en') return `${n} ${days ? 'day' : 'hour'}${n === 1 ? '' : 's'}`;
  return `${n} ${days ? 'hari' : 'jam'}`;
}

function refundText(pct: number, locale: Locale): string {
  if (locale === 'en') return pct >= 100 ? 'Full refund' : pct <= 0 ? 'No refund' : `${pct}% refund`;
  return pct >= 100 ? 'Bayaran balik penuh' : pct <= 0 ? 'Tiada bayaran balik' : `Bayaran balik ${pct}%`;
}

/** One plain sentence for each tier, one for the time after the last, and that the deposit is always returned. */
export function describePolicy(policy: PolicyInput, locale: Locale): string[] {
  const en = locale === 'en';
  const lines = byNotice(policy.tiers).map((t) =>
    en
      ? `${refundText(t.refund_pct, locale)} if you cancel ${notice(t.hours_before, locale)} or more before pickup.`
      : `${refundText(t.refund_pct, locale)} jika anda batalkan ${notice(t.hours_before, locale)} atau lebih sebelum ambil.`,
  );
  if (policy.tiers.length === 0) {
    lines.push(en ? `${refundText(policy.after_pct, locale)} whenever you cancel.` : `${refundText(policy.after_pct, locale)} bila-bila masa anda batalkan.`);
  } else {
    lines.push(en ? `${refundText(policy.after_pct, locale)} if you cancel later than that.` : `${refundText(policy.after_pct, locale)} jika anda batalkan lewat daripada itu.`);
  }
  lines.push(en ? 'The deposit is always returned.' : 'Deposit sentiasa dipulangkan.');
  return lines;
}

const isPct = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;

function validatePreset(value: unknown): CancellationPresets[CancellationPresetName] | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { tiers, after_pct } = value as { tiers?: unknown; after_pct?: unknown };
  if (!Array.isArray(tiers) || tiers.length > MAX_TIERS || !isPct(after_pct)) return null;
  const clean: CancellationTier[] = [];
  for (const tier of tiers) {
    if (typeof tier !== 'object' || tier === null) return null;
    const { hours_before, refund_pct } = tier as { hours_before?: unknown; refund_pct?: unknown };
    if (typeof hours_before !== 'number' || !Number.isInteger(hours_before) || hours_before < 1 || hours_before > MAX_TIER_HOURS) return null;
    if (!isPct(refund_pct)) return null;
    clean.push({ hours_before, refund_pct });
  }
  const sorted = byNotice(clean);
  // A refund never grows as pickup gets nearer, and no two tiers share a boundary.
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].hours_before === sorted[i - 1].hours_before || sorted[i].refund_pct > sorted[i - 1].refund_pct) return null;
  }
  if (sorted.length > 0 && after_pct > sorted[sorted.length - 1].refund_pct) return null;
  return { tiers: sorted, after_pct };
}

/** The three presets with tiers sorted by descending hours, or null when anything is out of range or out of order. */
export function validatePresets(value: unknown): CancellationPresets | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const flexible = validatePreset(record.flexible);
  const moderate = validatePreset(record.moderate);
  const strict = validatePreset(record.strict);
  return flexible && moderate && strict ? { flexible, moderate, strict } : null;
}

/** The rule a car's preset gives under these settings, as a booking stores it. */
export function policyFor(preset: CancellationPresetName, presets: CancellationPresets): CancellationPolicy {
  return { preset, ...presets[preset] };
}

/** True for a value the database could hold in vehicles.cancellation_preset. */
export function isPresetName(value: unknown): value is CancellationPresetName {
  return (PRESET_NAMES as readonly string[]).includes(value as string);
}

// The admin form: for each preset, a row per tier (`{preset}_hours_{n}`, `{preset}_pct_{n}`) and `{preset}_after`.
/** The values the form shows for these presets; an unused tier row is blank. */
export function presetFieldValues(presets: CancellationPresets): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of PRESET_NAMES) {
    const sorted = byNotice(presets[name].tiers);
    for (let i = 0; i < MAX_TIERS; i++) {
      values[`${name}_hours_${i + 1}`] = sorted[i] ? String(sorted[i].hours_before) : '';
      values[`${name}_pct_${i + 1}`] = sorted[i] ? String(sorted[i].refund_pct) : '';
    }
    values[`${name}_after`] = String(presets[name].after_pct);
  }
  return values;
}

/**
 * The presets the form describes, or null when a number is not a whole number, a row is half filled in, or the
 * result fails validatePresets. A row with both fields blank is no tier.
 */
export function presetsFromFields(read: (name: string) => string): CancellationPresets | null {
  const whole = (text: string) => (/^\d{1,4}$/.test(text) ? Number(text) : null);
  const built: Record<string, unknown> = {};
  for (const name of PRESET_NAMES) {
    const tiers: CancellationTier[] = [];
    for (let i = 1; i <= MAX_TIERS; i++) {
      const hours = read(`${name}_hours_${i}`).trim();
      const pct = read(`${name}_pct_${i}`).trim();
      if (hours === '' && pct === '') continue;
      const h = whole(hours);
      const p = whole(pct);
      if (h === null || p === null) return null;
      tiers.push({ hours_before: h, refund_pct: p });
    }
    const after = whole(read(`${name}_after`).trim());
    if (after === null) return null;
    built[name] = { tiers, after_pct: after };
  }
  return validatePresets(built);
}

/**
 * Who or what cancelled a booking, as the settlement treats it. An admin cancels either under the car's rule
 * (admin_policy) or with everything refunded (admin_full); a deadline the renter missed counts as the renter
 * cancelling then; papers that expired before pickup count as the host cancelling.
 */
export type CancelBy = 'renter' | 'host' | 'admin_policy' | 'admin_full' | 'no_show' | 'deadline' | 'expired_papers';

/**
 * What a cancellation costs each side, in sen: what goes back to the renter of each part of the payment, what is
 * kept of the rental, the platform's commission on that, what the host earns from it, and the host's penalty.
 * The delivery fees always come back in full (deliveryRefundSen), apart from the rental: rentalRefundSen plus
 * keptRentalSen is the rental alone, and the host never earns delivery fees from a cancellation. An outcome stored
 * before delivery fees existed has no deliveryRefundSen: read it with storedOutcome.
 */
export type CancellationOutcome = {
  by: CancelBy;
  refundPct: number;
  rentalRefundSen: number;
  serviceFeeRefundSen: number;
  depositRefundSen: number;
  deliveryRefundSen: number;
  keptRentalSen: number;
  commissionSen: number;
  hostEarningSen: number;
  hostPenaltySen: number;
};

/** A cancellation outcome as stored on a booking: one stored before delivery fees existed gives none back. */
export function storedOutcome(outcome: Omit<CancellationOutcome, 'deliveryRefundSen'> & { deliveryRefundSen?: number }): CancellationOutcome {
  return { ...outcome, deliveryRefundSen: outcome.deliveryRefundSen ?? 0 };
}

/** Cancellations under the car's rule: the renter's own, an admin applying the rule, and a missed deadline. */
const UNDER_THE_RULE: readonly CancelBy[] = ['renter', 'admin_policy', 'deadline'];
/** Cancellations the host answers for, which carry the penalty. */
const HOST_AT_FAULT: readonly CancelBy[] = ['host', 'expired_papers'];

/**
 * What a cancellation made at `now` costs each side. The refund percentage applies to the rental only; the service
 * fee comes back only with a full refund, and the deposit and the delivery fees always come back whole, whoever
 * cancels (a no-show and the host included). The host earns the part of the rental that is kept, less commission at
 * the booking's rate, and nothing of the delivery fees. A no-show is settled at the rule's last tier.
 */
export function cancellationOutcome(input: {
  by: CancelBy;
  policy: PolicyInput;
  startsAt: Date;
  now: Date;
  rentalSen: number;
  serviceFeeSen: number;
  depositSen: number;
  /** The booking's pickup and return fees together, as paid (0 when nothing was paid). */
  deliverySen: number;
  commissionPct: number;
  hostIsBusiness: boolean;
  penaltySen: number;
}): CancellationOutcome {
  const { by } = input;
  const pct = UNDER_THE_RULE.includes(by) ? refundPct(input.policy, input.startsAt, input.now) : by === 'no_show' ? input.policy.after_pct : 100;
  const rentalRefundSen = percentOf(input.rentalSen, pct);
  const keptRentalSen = input.rentalSen - rentalRefundSen;
  const commissionSen = percentOf(keptRentalSen, input.commissionPct);
  return {
    by,
    refundPct: pct,
    rentalRefundSen,
    serviceFeeRefundSen: pct >= 100 ? input.serviceFeeSen : 0,
    depositRefundSen: input.depositSen,
    deliveryRefundSen: input.deliverySen,
    keptRentalSen,
    commissionSen,
    hostEarningSen: keptRentalSen - commissionSen,
    hostPenaltySen: HOST_AT_FAULT.includes(by) && !input.hostIsBusiness ? input.penaltySen : 0,
  };
}

/**
 * Whether the renter may cancel the booking themselves: only while it is confirmed and not picked up, and only a booking
 * made under these rules (it keeps the rule it was quoted under). A booking made before them has no rule of its own;
 * cancelling it in one click under today's Moderate rule could promise a refund other than the terms it was sold under,
 * so its renter keeps what they had before (contacting the business) and only the admin cancels it.
 */
export function renterMayCancel(booking: { status: string; rental_status: string; cancellation_policy: unknown }): boolean {
  return booking.status === 'confirmed' && booking.rental_status === 'not_started' && booking.cancellation_policy != null;
}
