'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { GENERIC_ERROR, echo, str, type FormState, type Msg } from '@/lib/admin/form';
import { MONEY_SETTINGS, MoneySettings } from '@/lib/admin/money-settings';
import { audit } from '@/lib/audit';
import { assertAdmin, type SessionUser } from '@/lib/auth';
import { MAX_PICKUP_INSTRUCTIONS, businessHostNames } from '@/lib/host/rules';
import { getLaunchStatus, getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';

const FORBIDDEN: Msg = ['Anda tidak dibenarkan melakukan tindakan ini.', 'You are not allowed to do this.'];

async function admin(): Promise<SessionUser | null> {
  try {
    return await assertAdmin();
  } catch {
    return null;
  }
}

const optionalEmail = z.union([z.literal(''), z.string().trim().email().max(200)]);
// "Bangi Car Rental <tempahan@bangicarrental.my>" or a bare address.
const sender = z.union([z.literal(''), z.string().trim().max(200).regex(/^([^<>]+<[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)$/)]);
const text = (max: number) => z.string().trim().max(max);
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const Settings = z.object({
  company_name: text(160),
  display_name: text(80).min(2),
  contact_phone: text(30),
  contact_email: optionalEmail,
  pickup_area: text(80).min(2),
  pickup_instructions_ms: text(MAX_PICKUP_INSTRUCTIONS),
  pickup_instructions_en: text(MAX_PICKUP_INSTRUCTIONS),
  operating_hours_ms: text(500),
  operating_hours_en: text(500),
  cancellation_terms_ms: text(4000),
  cancellation_terms_en: text(4000),
  lead_time_hours: int(0, 720),
  verification_deadline_hours: int(0, 720),
  hold_minutes: int(30, 120),
  max_rental_days: int(1, 365),
  document_retention_days: int(0, 3650),
  email_from: sender,
  email_reply_to: optionalEmail,
  admin_alert_email: optionalEmail,
  payment_provider: z.enum(['billplz', 'stripe']),
});

export async function saveSettingsAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const input = Object.fromEntries(Object.keys(Settings.shape).map((key) => [key, str(form, key)]));
  const parsed = Settings.safeParse(input);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))].join(', ');
    return { error: [`Semak medan ini: ${fields}`, `Check these fields: ${fields}`], values };
  }

  const db = createServiceClient();
  const before = await getSettings();
  const changed = Object.keys(parsed.data).filter((key) => String((before as unknown as Record<string, unknown>)[key]) !== String((parsed.data as Record<string, unknown>)[key]));

  // The business host (the one host with no account) carries the business's names: its legal
  // name is the registered company name (or the display name when there is none) and is the
  // party named in the agreement; its display name is shown on the business's cars.
  const { data: businessHost, error: hostError } = await db.from('hosts').select('id, legal_name, display_name').eq('is_business', true).maybeSingle();
  if (hostError) return { error: GENERIC_ERROR, values };
  const hostNames = businessHostNames(parsed.data);
  const hostChanged = !!businessHost && (businessHost.legal_name !== hostNames.legal_name || businessHost.display_name !== hostNames.display_name);

  if (changed.length === 0 && !hostChanged) return { ok: ['Tiada perubahan.', 'Nothing changed.'], values };
  if (changed.length > 0) {
    const { error } = await db
      .from('app_settings')
      .update({ ...parsed.data, updated_at: new Date().toISOString(), updated_by: actor.id })
      .eq('id', 1);
    if (error) return { error: GENERIC_ERROR, values };
    // Field names only: the audit log does not copy addresses or instructions.
    await audit({ actor, action: 'settings.updated', entityType: 'app_settings', entityId: '1', metadata: { changed } });
  }
  if (businessHost && hostChanged) {
    const { error } = await db
      .from('hosts')
      .update({ ...hostNames, updated_at: new Date().toISOString() })
      .eq('id', businessHost.id);
    if (error) {
      return {
        error: [
          'Tetapan disimpan, tetapi nama hos perniagaan tidak dapat dikemas kini. Simpan sekali lagi.',
          'Settings saved, but the business host’s name could not be updated. Save again.',
        ],
        values,
      };
    }
    await audit({
      actor,
      action: 'host.business_names_updated',
      entityType: 'host',
      entityId: businessHost.id,
      metadata: { changed: (['legal_name', 'display_name'] as const).filter((key) => businessHost[key] !== hostNames[key]) },
    });
    revalidatePath('/admin/listings');
    revalidatePath('/cars', 'layout');
  }
  revalidatePath('/admin/settings');
  revalidatePath('/admin');
  revalidatePath('/');
  return { ok: ['Tetapan disimpan.', 'Settings saved.'], values };
}

const HostSettings = z.object({
  host_postcodes: z.array(z.string().regex(/^\d{5}$/)).min(1).max(50),
  host_terms_version: int(1, 1000),
  host_terms_ms: text(20000),
  host_terms_en: text(20000),
  max_vehicle_age_years: int(1, 50),
  ...MoneySettings.shape,
});

/**
 * Who may host, which terms they accept, how old a car may be, and the money settings: the renter's service fee, the
 * commission taken from hosts and the wait before a deposit is returned. Whether renters can book community cars is a
 * switch beside them. Each booking keeps the percentages it was made with, so a change only affects later bookings.
 */
export async function saveHostSettingsAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const values = echo(form);
  const parsed = HostSettings.safeParse({
    // Postcodes may be typed with commas, spaces or new lines.
    host_postcodes: [...new Set(str(form, 'host_postcodes').split(/[\s,;]+/).map((p) => p.replace(/\D/g, '')).filter(Boolean))],
    host_terms_version: str(form, 'host_terms_version'),
    host_terms_ms: str(form, 'host_terms_ms'),
    host_terms_en: str(form, 'host_terms_en'),
    max_vehicle_age_years: str(form, 'max_vehicle_age_years'),
    renter_fee_pct: str(form, 'renter_fee_pct'),
    host_commission_pct: str(form, 'host_commission_pct'),
    deposit_release_hours: str(form, 'deposit_release_hours'),
  });
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))].join(', ');
    return { error: [`Semak medan ini: ${fields}. Poskod mesti 5 digit.`, `Check these fields: ${fields}. Postcodes must be 5 digits.`], values };
  }
  const next = { ...parsed.data, community_bookings_enabled: form.get('community_bookings_enabled') === 'on' };

  const before = (await getSettings()) as unknown as Record<string, unknown>;
  // Community bookings open only once the host terms and the price limits are in place. Closing them is always allowed.
  if (next.community_bookings_enabled && before.community_bookings_enabled !== true) {
    const launch = await getLaunchStatus();
    // The terms may be filled in by this same save, so the submitted text counts, not the stored one.
    const termsSaved = !!next.host_terms_ms.trim() && !!next.host_terms_en.trim();
    const missing = launch.communityItems.filter((item) => !(item.key === 'host_terms' ? termsSaved : item.done));
    if (missing.length > 0) {
      return {
        error: [
          `Tempahan komuniti belum boleh dibuka. Lengkapkan dahulu:\n${missing.map((i) => `• ${i.ms}`).join('\n')}`,
          `Community bookings cannot be opened yet. Complete these first:\n${missing.map((i) => `• ${i.en}`).join('\n')}`,
        ],
        values,
      };
    }
  }
  const changed = Object.keys(next).filter((key) => String(before[key]) !== String((next as Record<string, unknown>)[key]));
  if (changed.length === 0) return { ok: ['Tiada perubahan.', 'Nothing changed.'], values };
  const { error } = await createServiceClient()
    .from('app_settings')
    .update({ ...next, updated_at: new Date().toISOString(), updated_by: actor.id })
    .eq('id', 1);
  if (error) return { error: GENERIC_ERROR, values };
  await audit({
    actor,
    action: 'settings.updated',
    entityType: 'app_settings',
    entityId: '1',
    metadata: {
      changed,
      ...(changed.includes('community_bookings_enabled') ? { community_bookings_enabled: next.community_bookings_enabled } : {}),
      // The money settings are numbers, so the audit log keeps what they were and what they became.
      ...Object.fromEntries(MONEY_SETTINGS.filter((key) => changed.includes(key)).map((key) => [key, { from: before[key], to: next[key] }])),
    },
  });
  revalidatePath('/admin/settings');
  revalidatePath('/host/apply');
  revalidatePath('/cars', 'layout');
  revalidatePath('/');
  return { ok: ['Tetapan hos disimpan.', 'Host settings saved.'], values };
}

/** Live payments can only be switched on once every launch item is complete. Enforced here, not in the UI. */
export async function setLivePaymentsAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await admin();
  if (!actor) return { error: FORBIDDEN };
  const enable = form.get('enable') === 'true';
  if (enable) {
    const launch = await getLaunchStatus();
    if (!launch.complete) {
      const todoMs = launch.items.filter((i) => !i.done).map((i) => `• ${i.ms}`).join('\n');
      const todoEn = launch.items.filter((i) => !i.done).map((i) => `• ${i.en}`).join('\n');
      return { error: [`Lengkapkan dahulu:\n${todoMs}`, `Complete these first:\n${todoEn}`] };
    }
    if (launch.paymentMode !== 'live') {
      return { error: ['Kunci Stripe yang dipasang ialah kunci ujian. Pasang kunci live (sk_live_…) dan rahsia webhook live dahulu.', 'The installed Stripe key is a test key. Install the live key (sk_live_…) and the live webhook secret first.'] };
    }
  }
  const { error } = await createServiceClient()
    .from('app_settings')
    .update({ live_payments_enabled: enable, updated_at: new Date().toISOString(), updated_by: actor.id })
    .eq('id', 1);
  if (error) return { error: GENERIC_ERROR };
  await audit({ actor, action: enable ? 'settings.live_payments_enabled' : 'settings.live_payments_disabled', entityType: 'app_settings', entityId: '1' });
  revalidatePath('/admin/settings');
  revalidatePath('/admin');
  revalidatePath('/');
  return enable
    ? { ok: ['Bayaran sebenar dihidupkan. Pelanggan kini dicaj wang sebenar.', 'Live payments enabled. Customers are now charged real money.'] }
    : { ok: ['Bayaran sebenar dimatikan. Tempahan awam ditutup dalam mod live.', 'Live payments disabled. Public bookings are closed in live mode.'] };
}
