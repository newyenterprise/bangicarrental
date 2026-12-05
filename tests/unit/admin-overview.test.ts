import { describe, expect, it } from 'vitest';
import { hostChoices, hostFilterValue } from '@/lib/admin/host-filter';
import { bookingConcerns } from '@/lib/host/concerns';
import { DEFAULT_PRESETS } from '@/lib/cancellation-rules';
import { communityLaunchItems, hostAgreementReady, itemsOpenAfterSave, placesAgreementGaps, placesAgreementReady, splitLaunchItems, type CommunityLaunchInput, type LaunchItem } from '@/lib/launch';

const open = { status: 'confirmed', rental_status: 'not_started', handover_refused_at: null } as const;
const car = { listing_status: 'listed', road_tax_expiry: '2027-06-01', insurance_expiry: '2027-06-01' } as const;
const host = { status: 'approved' } as const;
const today = '2026-12-03';

describe('bookingConcerns', () => {
  it('has nothing to say about an upcoming booking on a listed car of an approved host', () => {
    expect(bookingConcerns({ booking: open, vehicle: car, host, todayKey: today })).toEqual([]);
  });

  it('flags a car that is paused, suspended or waiting for review', () => {
    for (const status of ['paused', 'suspended', 'pending_review'] as const) {
      expect(bookingConcerns({ booking: open, vehicle: { ...car, listing_status: status }, host, todayKey: today })).toEqual([{ kind: 'listing', status }]);
    }
  });

  it('flags expired papers but not a paper that expires today or has no date', () => {
    expect(bookingConcerns({ booking: open, vehicle: { ...car, road_tax_expiry: '2026-12-02', insurance_expiry: '2026-11-30' }, host, todayKey: today })).toEqual([
      { kind: 'paper', paper: 'road_tax' },
      { kind: 'paper', paper: 'insurance' },
    ]);
    expect(bookingConcerns({ booking: open, vehicle: { ...car, road_tax_expiry: today, insurance_expiry: null }, host, todayKey: today })).toEqual([]);
  });

  it('flags a host who is not approved', () => {
    expect(bookingConcerns({ booking: open, vehicle: car, host: { status: 'suspended' }, todayKey: today })).toEqual([{ kind: 'host', status: 'suspended' }]);
  });

  it('flags a booking whose host could not hand the car over, unless it is cancelled', () => {
    const refused = { status: 'confirmed', rental_status: 'not_started', handover_refused_at: '2026-12-03T01:00:00Z' } as const;
    expect(bookingConcerns({ booking: refused, vehicle: car, host, todayKey: today })).toEqual([{ kind: 'refused' }]);
    expect(bookingConcerns({ booking: { ...refused, status: 'cancelled' }, vehicle: car, host, todayKey: today })).toEqual([]);
  });

  it('stops flagging a refused handover once the car is picked up', () => {
    const pickedUp = { status: 'confirmed', rental_status: 'picked_up', handover_refused_at: '2026-12-03T01:00:00Z' } as const;
    expect(bookingConcerns({ booking: pickedUp, vehicle: car, host, todayKey: today })).toEqual([]);
    expect(bookingConcerns({ booking: { ...pickedUp, rental_status: 'returned' }, vehicle: car, host, todayKey: today })).toEqual([]);
  });

  it('ignores a booking that is no longer upcoming', () => {
    const onRental = { status: 'confirmed', rental_status: 'picked_up', handover_refused_at: null } as const;
    expect(bookingConcerns({ booking: onRental, vehicle: { ...car, listing_status: 'paused' }, host: { status: 'suspended' }, todayKey: today })).toEqual([]);
  });
});

describe('host filter', () => {
  const L = (ms: string) => ms;
  const hosts = [
    { id: '11111111-1111-4111-8111-111111111111', is_business: false, display_name: 'Zara', legal_name: 'Zara Binti Ali' },
    { id: '22222222-2222-4222-8222-222222222222', is_business: true, display_name: 'Bangi Car Rental', legal_name: 'Bangi Enterprise' },
    { id: '33333333-3333-4333-8333-333333333333', is_business: false, display_name: '', legal_name: 'Aina Binti Hassan' },
  ];

  it('lists the business first, then hosts by name', () => {
    expect(hostChoices(hosts, L).map((c) => c.id)).toEqual([hosts[1].id, hosts[2].id, hosts[0].id]);
    expect(hostChoices(hosts, L)[0].label).toBe('Perniagaan · Bangi Car Rental');
  });

  it('accepts only a host id that is in the list', () => {
    const choices = hostChoices(hosts, L);
    expect(hostFilterValue(hosts[0].id, choices)).toBe(hosts[0].id);
    expect(hostFilterValue('44444444-4444-4444-8444-444444444444', choices)).toBe('');
    expect(hostFilterValue("x'); drop table hosts;--", choices)).toBe('');
    expect(hostFilterValue(undefined, choices)).toBe('');
    expect(hostFilterValue([hosts[0].id], choices)).toBe('');
  });
});

describe('launch checklist split', () => {
  const item = (key: string, done: boolean, scope?: LaunchItem['scope']): LaunchItem => ({ key, done, scope, ms: key, en: key, href: '/' });

  it('lets only the business items decide complete, as before hosts existed', () => {
    const split = splitLaunchItems([item('company', true), item('limits', false, 'community'), item('host_terms', false, 'community'), item('agreement', true)]);
    expect(split.complete).toBe(true);
    expect(split.items.map((i) => i.key)).toEqual(['company', 'agreement']);
    expect(split.communityItems.map((i) => i.key)).toEqual(['limits', 'host_terms']);
    expect(split.communityReady).toBe(false);
  });

  it('is incomplete when a business item is missing, whatever the community items say', () => {
    expect(splitLaunchItems([item('company', false), item('limits', true, 'community')]).complete).toBe(false);
  });

  it('is community ready only when every community item is done', () => {
    expect(splitLaunchItems([item('limits', true, 'community'), item('host_terms', false, 'community')]).communityReady).toBe(false);
    expect(splitLaunchItems([item('limits', true, 'community'), item('host_terms', true, 'community')]).communityReady).toBe(true);
    expect(splitLaunchItems([item('company', true)]).communityReady).toBe(true);
  });
});

describe('community launch items', () => {
  const body = 'Between {{host_name}} and the renter. Paid online: {{total_paid}}';
  const ready: CommunityLaunchInput = {
    limitsDone: true,
    hostTerms: { ms: 'Terma', en: 'Terms' },
    published: [
      { locale: 'ms', body },
      { locale: 'en', body },
    ],
    feesConfirmed: true,
    presets: DEFAULT_PRESETS,
  };
  const keys = (input: CommunityLaunchInput) => splitLaunchItems(communityLaunchItems(input)).communityItems.map((i) => [i.key, i.done]);

  it('has the five items, none of which holds back the business', () => {
    const split = splitLaunchItems(communityLaunchItems({ ...ready, limitsDone: false, feesConfirmed: false }));
    expect(split.communityItems.map((i) => i.key)).toEqual(['limits', 'host_terms', 'agreement_host', 'fees', 'presets']);
    expect(split.items).toEqual([]);
    expect(split.complete).toBe(true);
  });

  it('is community ready only when all five are done', () => {
    expect(splitLaunchItems(communityLaunchItems(ready)).communityReady).toBe(true);
    const undone: Partial<CommunityLaunchInput>[] = [
      { limitsDone: false },
      { hostTerms: { ms: 'Terma', en: '  ' } },
      { published: [{ locale: 'ms', body }] },
      { feesConfirmed: false },
      { presets: { ...DEFAULT_PRESETS, strict: { tiers: [{ hours_before: 24, refund_pct: 50 }], after_pct: 80 } } },
    ];
    for (const change of undone) {
      const split = splitLaunchItems(communityLaunchItems({ ...ready, ...change }));
      expect(split.communityReady, JSON.stringify(change)).toBe(false);
      expect(split.communityItems.filter((i) => !i.done)).toHaveLength(1);
    }
    expect(keys({ ...ready, feesConfirmed: false })).toEqual([['limits', true], ['host_terms', true], ['agreement_host', true], ['fees', false], ['presets', true]]);
  });

  it('points each open item at the page where it is fixed, in both languages', () => {
    const hrefs = Object.fromEntries(communityLaunchItems(ready).map((i) => [i.key, i.href]));
    expect(hrefs).toEqual({ limits: '/admin/fleet', host_terms: '/admin/settings', agreement_host: '/admin/agreement', fees: '/admin/settings#hosting', presets: '/admin/settings#hosting' });
    for (const item of communityLaunchItems(ready)) expect(item.ms && item.en && item.ms !== item.en, item.key).toBeTruthy();
  });

  describe('the host agreement', () => {
    it('needs the host and the total paid in both languages', () => {
      expect(hostAgreementReady([{ locale: 'ms', body }, { locale: 'en', body }])).toBe(true);
      expect(hostAgreementReady([{ locale: 'ms', body }])).toBe(false);
      expect(hostAgreementReady([])).toBe(false);
      // The old starter text names the company, and one that says the deposit is paid at pickup has no total.
      expect(hostAgreementReady([{ locale: 'ms', body }, { locale: 'en', body: 'Between {{company_name}} and {{renter_name}}. {{total_paid}}' }])).toBe(false);
      expect(hostAgreementReady([{ locale: 'ms', body }, { locale: 'en', body: 'Between {{host_name}} and {{renter_name}}.' }])).toBe(false);
    });

    it('reads a placeholder written with spaces, as the agreement does, and each language by itself', () => {
      expect(hostAgreementReady([{ locale: 'ms', body: '{{ host_name }} {{ total_paid }}' }, { locale: 'en', body: '{{host_name}} {{total_paid}}' }])).toBe(true);
      // Two templates that each have one placeholder are not one template that has both.
      expect(hostAgreementReady([{ locale: 'ms', body }, { locale: 'en', body: '{{host_name}}' }, { locale: 'en', body: '{{total_paid}}' }])).toBe(false);
    });
  });

  describe('the places agreement', () => {
    const full = '{{pickup_place}} {{return_place}} {{delivery_fees}}';
    const t = (locale: string, version: number, body: string, status = 'published') => ({ locale, version, body, status });

    it('is ready when the newest published template in each language names both places and the delivery fees', () => {
      expect(placesAgreementReady([t('ms', 4, full), t('en', 4, '{{ pickup_place }} {{return_place}} {{ delivery_fees }}')])).toBe(true);
      expect(placesAgreementGaps([t('ms', 4, full), t('en', 4, full)])).toEqual([]);
    });

    it('is not ready when the English template lacks {{delivery_fees}}, and says so', () => {
      const templates = [t('ms', 4, full), t('en', 4, '{{pickup_place}} {{return_place}}')];
      expect(placesAgreementReady(templates)).toBe(false);
      expect(placesAgreementGaps(templates)).toEqual([{ locale: 'en', missing: ['delivery_fees'] }]);
    });

    it('is not ready when a language has nothing published, and drafts and older versions do not count', () => {
      expect(placesAgreementReady([t('ms', 4, full)])).toBe(false);
      expect(placesAgreementGaps([t('ms', 4, full)])).toEqual([{ locale: 'en', missing: ['pickup_place', 'return_place', 'delivery_fees'] }]);
      expect(placesAgreementReady([t('ms', 4, full), t('en', 5, full, 'draft'), t('en', 4, 'old')])).toBe(false);
      // The newest published one decides, not an older one that happens to have the placeholders.
      expect(placesAgreementReady([t('ms', 4, full), t('en', 3, full), t('en', 4, '{{pickup_place}}')])).toBe(false);
      expect(placesAgreementReady([t('ms', 4, full), t('en', 3, '{{pickup_place}}'), t('en', 4, full)])).toBe(true);
      expect(placesAgreementReady([])).toBe(false);
    });
  });

  describe('switching on with the settings form', () => {
    const items = (change: Partial<CommunityLaunchInput>) => communityLaunchItems({ ...ready, ...change });

    it('lets the save itself count for the host terms, the fees and the rules, and for nothing else', () => {
      const all = items({ limitsDone: false, hostTerms: { ms: '', en: '' }, published: [], feesConfirmed: false, presets: null });
      expect(itemsOpenAfterSave(all, true).map((i) => i.key)).toEqual(['limits', 'agreement_host']);
      expect(itemsOpenAfterSave(all, false).map((i) => i.key)).toEqual(['limits', 'host_terms', 'agreement_host']);
    });

    it('opens when only what the save fills in is missing', () => {
      expect(itemsOpenAfterSave(items({ hostTerms: { ms: '', en: '' }, feesConfirmed: false }), true)).toEqual([]);
      // Terms that are stored but cleared by this very save do not count: the submitted text decides.
      expect(itemsOpenAfterSave(items({}), false).map((i) => i.key)).toEqual(['host_terms']);
    });
  });
});
