import { validatePresets } from './cancellation-rules';

export type LaunchItem = {
  key: string;
  done: boolean;
  ms: string;
  en: string;
  href: string;
  /** 'community' items are needed before community bookings open, not before the business's own bookings. */
  scope?: 'business' | 'community';
};

/**
 * Splits the checklist. Only the business items count toward `complete` (and so toward opening live
 * bookings), exactly as before hosts existed; the community items decide `communityReady`.
 */
export function splitLaunchItems(all: LaunchItem[]): { items: LaunchItem[]; communityItems: LaunchItem[]; complete: boolean; communityReady: boolean } {
  const communityItems = all.filter((i) => i.scope === 'community');
  const items = all.filter((i) => i.scope !== 'community');
  return { items, communityItems, complete: items.every((i) => i.done), communityReady: communityItems.every((i) => i.done) };
}

const HOST_NAME = /\{\{\s*host_name\s*\}\}/;
const TOTAL_PAID = /\{\{\s*total_paid\s*\}\}/;

/**
 * Whether the published agreement is the one community bookings need: a template published in both languages, each
 * naming the host (`{{host_name}}`) and giving the total the renter paid online (`{{total_paid}}`). The older starter
 * text names the company and says the deposit is paid at pickup.
 */
export function hostAgreementReady(published: { locale: string; body: string }[]): boolean {
  return ['ms', 'en'].every((locale) => published.some((t) => t.locale === locale && HOST_NAME.test(t.body) && TOTAL_PAID.test(t.body)));
}

export type CommunityLaunchInput = {
  /** Every car type that is shown has its price limits (limitsComplete). */
  limitsDone: boolean;
  hostTerms: { ms: string; en: string };
  /** The published agreement templates. */
  published: { locale: string; body: string }[];
  /** An admin has saved the fees (app_settings.fees_confirmed). */
  feesConfirmed: boolean;
  /** app_settings.cancellation_presets as stored. */
  presets: unknown;
};

/**
 * What must be in place before community bookings can be switched on. None of it holds back the business's own
 * bookings. The order is the order the owner works through them.
 */
export function communityLaunchItems(input: CommunityLaunchInput): LaunchItem[] {
  return [
    { key: 'limits', scope: 'community', done: input.limitsDone, ms: 'Had harga untuk setiap jenis kereta', en: 'Price limits for every car type', href: '/admin/fleet' },
    { key: 'host_terms', scope: 'community', done: !!input.hostTerms.ms.trim() && !!input.hostTerms.en.trim(), ms: 'Terma hos (BM dan English)', en: 'Host terms (BM and English)', href: '/admin/settings' },
    {
      key: 'agreement_host',
      scope: 'community',
      done: hostAgreementReady(input.published),
      ms: 'Perjanjian yang menamakan hos dan jumlah dibayar, diterbitkan (BM dan English)',
      en: 'Agreement naming the host and the total paid, published (BM and English)',
      href: '/admin/agreement',
    },
    { key: 'fees', scope: 'community', done: input.feesConfirmed, ms: 'Yuran perkhidmatan dan komisen hos disahkan (simpan tetapan hos sekali)', en: 'Service fee and host commission confirmed (save the host settings once)', href: '/admin/settings#hosting' },
    { key: 'presets', scope: 'community', done: validatePresets(input.presets) !== null, ms: 'Peraturan pembatalan yang sah', en: 'Valid cancellation rules', href: '/admin/settings#hosting' },
  ];
}

/**
 * The community items still open when the host settings form is saved with community bookings switched on. The save
 * itself counts for three of them: it carries the host terms as typed (`hostTermsSaved`), it confirms the fees (it is
 * the fees form), and it is refused before this point unless the cancellation rules in it are valid.
 */
export function itemsOpenAfterSave(items: LaunchItem[], hostTermsSaved: boolean): LaunchItem[] {
  return items.filter((item) => !(item.key === 'host_terms' ? hostTermsSaved : item.key === 'fees' || item.key === 'presets' ? true : item.done));
}

/**
 * The agreement check for KLIA and address delivery: whether the published agreement in both languages names both
 * places and the delivery fees (`{{pickup_place}}`, `{{return_place}}`, `{{delivery_fees}}`). KLIA and address are
 * offered only while it holds. Every agreement passes for now; the placeholders and the check itself come with the
 * agreement's place fields.
 */
export function placesAgreementReady(templates: { locale: string; body: string; status: string }[]): boolean {
  void templates;
  return true;
}
