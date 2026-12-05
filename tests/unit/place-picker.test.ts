import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PlacePicker, type ChosenPlaces, type OfferedPlaces } from '@/app/(site)/book/PlacePicker';
import { I18nProvider } from '@/lib/i18n/client';
import { en } from '@/lib/i18n/en';

const offered: OfferedPlaces = { klia: true, address: true, kliaFeeSen: 5000, baseFeeSen: 1000, perKmSen: 150, maxKm: 50 };

/** The picker as the page renders it, and the value each named hidden field would post with the GET form. */
function posted(chosen: ChosenPlaces): Record<string, string[]> {
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      // The children are the third argument; the props type still names them.
      { locale: 'en', d: en } as ComponentProps<typeof I18nProvider>,
      createElement(PlacePicker, { car: 'car-1', from: '2031-01-03T10:00', to: '2031-01-05T10:00', offered, chosen }),
    ),
  );
  const fields: Record<string, string[]> = {};
  for (const tag of html.match(/<input[^>]*>/g) ?? []) {
    if (!/type="hidden"/.test(tag)) continue;
    const name = /name="([^"]*)"/.exec(tag)?.[1];
    if (!name) continue;
    (fields[name] ??= []).push(/value="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  return fields;
}

describe('the place picker keeps every address already picked', () => {
  it('keeps a priced pickup address while the return address is still being searched for', () => {
    const fields = posted({ pickup: 'address', pickupPlaceId: 'pl_X', pickupAddress: { address: 'Seksyen 9, Bangi', km: 13 }, return: 'address' });
    expect(fields.pickup_pid).toEqual(['pl_X']);
    expect(fields.return_pid).toEqual(['']);
  });

  it('keeps both picked addresses when the page could not price them (pending or refused)', () => {
    const fields = posted({ pickup: 'address', pickupPlaceId: 'pl_X', return: 'address', returnPlaceId: 'pl_Y' });
    expect(fields.pickup_pid).toEqual(['pl_X']);
    expect(fields.return_pid).toEqual(['pl_Y']);
  });

  it('keeps a picked return address while a KLIA pickup waits for its flight', () => {
    const fields = posted({ pickup: 'klia_t1', return: 'address', returnPlaceId: 'pl_Y' });
    expect(fields.return_pid).toEqual(['pl_Y']);
    expect(fields.pickup_pid).toBeUndefined();
  });

  it('posts the car, the dates and no address field for a place that is not an address', () => {
    const fields = posted({ pickup: 'host', return: 'klia_t2' });
    expect(fields).toEqual({ car: ['car-1'], from: ['2031-01-03T10:00'], to: ['2031-01-05T10:00'] });
  });
});
