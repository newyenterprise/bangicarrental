import 'server-only';
import { cache } from 'react';
import { otherProvider, providerMode, type PaymentMode, type PaymentProvider } from './env';
import { limitsComplete } from './host/limits';
import { configuredMethods } from './payment-methods';
import { communityLaunchItems, splitLaunchItems, type LaunchItem } from './launch';
import { createServiceClient } from './supabase/server';
import type { Locale } from './i18n/config';
import type { Settings } from './types';

export const getSettings = cache(async (): Promise<Settings> => {
  const { data, error } = await createServiceClient().from('app_settings').select('*').eq('id', 1).single();
  if (error || !data) throw new Error('Settings row is missing. Have the migrations been applied?');
  return data as Settings;
});

export function localized(settings: Settings, field: 'pickup_instructions' | 'operating_hours' | 'cancellation_terms', locale: Locale): string {
  const primary = settings[`${field}_${locale}`];
  return (primary || settings[`${field}_${locale === 'ms' ? 'en' : 'ms'}`] || '').trim();
}

export type LaunchStatus = {
  /** The items that gate the business's own bookings. */
  items: LaunchItem[];
  complete: boolean;
  /** Items needed before community (host) bookings may be switched on. They never gate the business's bookings. */
  communityItems: LaunchItem[];
  communityReady: boolean;
  /** Mode of the provider customers are actually sent to. */
  paymentMode: PaymentMode;
  /** The provider in use: the chosen primary, or the backup when the primary has no credentials. */
  provider: PaymentProvider;
  /** A second provider to try if the first cannot create the payment. Only ever one in the same mode. */
  backup: PaymentProvider | null;
  /** What a renter may pick between at checkout: the providers configured in the same mode as `provider`, it first. */
  methods: PaymentProvider[];
  /** Whether a visitor may start checkout right now. */
  bookingsOpen: boolean;
};

/**
 * Launch checklist. Real (live) payments stay off until the operator has
 * confirmed every item and switched live payments on. With test keys the
 * site is bookable so the whole journey can be rehearsed.
 */
export const getLaunchStatus = cache(async (): Promise<LaunchStatus> => {
  const db = createServiceClient();
  const settings = await getSettings();
  const [{ data: templates }, { data: units }, { data: models }] = await Promise.all([
    db.from('agreement_templates').select('locale, body').eq('status', 'published'),
    // The business's own cars: the ones the owner fills in. A host's cars are checked when they are approved.
    db
      .from('vehicles')
      .select('registration_no, pickup_instructions_ms, pickup_instructions_en, hosts!inner(is_business)')
      .eq('listing_status', 'listed')
      .eq('hosts.is_business', true),
    db.from('vehicle_models').select('status, min_daily_rate_sen, max_daily_rate_sen'),
  ]);
  const publishedTemplates = templates ?? [];
  const published = new Set(publishedTemplates.map((t) => t.locale));
  const businessCars = units ?? [];
  const primary: PaymentProvider = settings.payment_provider === 'stripe' ? 'stripe' : 'billplz';
  const secondary = otherProvider(primary);
  const provider = providerMode(primary) !== 'unconfigured' ? primary : secondary;
  const mode = providerMode(provider);
  // Never fall back across modes: a test payment must not confirm a real booking, or the reverse.
  const backup = provider === primary && mode !== 'unconfigured' && providerMode(secondary) === mode ? secondary : null;
  const webhookReady = provider === 'stripe' ? !!process.env.STRIPE_WEBHOOK_SECRET : true;

  const items: LaunchItem[] = [
    { key: 'company', done: !!settings.company_name.trim() && !!settings.contact_phone.trim(), ms: 'Nama syarikat dan nombor telefon', en: 'Company name and contact phone', href: '/admin/settings' },
    { key: 'pickup', done: businessCars.length > 0 && businessCars.every((c) => !!c.pickup_instructions_ms.trim() && !!c.pickup_instructions_en.trim()), ms: 'Arahan ambil untuk kereta syarikat (BM dan English)', en: "Pickup instructions on the business's cars (BM and English)", href: '/admin/listings' },
    { key: 'cancellation', done: !!settings.cancellation_terms_ms.trim() && !!settings.cancellation_terms_en.trim(), ms: 'Terma pembatalan (BM dan English)', en: 'Cancellation terms (BM and English)', href: '/admin/settings' },
    { key: 'units', done: businessCars.length > 0 && businessCars.every((c) => c.registration_no.trim() !== ''), ms: 'No. pendaftaran untuk setiap kereta syarikat yang disenaraikan', en: 'Registration number for every listed car of the business', href: '/admin/listings' },
    { key: 'agreement', done: published.has('ms') && published.has('en'), ms: 'Perjanjian diterbitkan (BM dan English)', en: 'Agreement published (BM and English)', href: '/admin/agreement' },
    { key: 'email', done: !!(settings.email_from.trim() || process.env.EMAIL_FROM) && !!process.env.RESEND_API_KEY, ms: 'Emel penghantar dan kunci Resend', en: 'Sender email and Resend key', href: '/admin/settings' },
    { key: 'payments', done: mode !== 'unconfigured' && webhookReady, ms: 'Kunci penyedia bayaran (Billplz atau Stripe)', en: 'Payment provider keys (Billplz or Stripe)', href: '/admin/settings' },
    ...communityLaunchItems({
      limitsDone: limitsComplete(models ?? []),
      hostTerms: { ms: settings.host_terms_ms, en: settings.host_terms_en },
      published: publishedTemplates,
      feesConfirmed: settings.fees_confirmed,
      presets: settings.cancellation_presets,
    }),
  ];
  const { items: gating, communityItems, complete, communityReady } = splitLaunchItems(items);
  const bookingsOpen = mode === 'test' || (mode === 'live' && complete && settings.live_payments_enabled);
  return { items: gating, complete, communityItems, communityReady, paymentMode: mode, provider, backup, methods: configuredMethods(provider, providerMode), bookingsOpen };
});
