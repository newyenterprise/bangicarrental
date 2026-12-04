import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DateSearch } from '@/components/DateSearch';
import { en } from '@/lib/i18n/en';
import { ms } from '@/lib/i18n/ms';

const render = (props: Partial<Parameters<typeof DateSearch>[0]> & { d: Parameters<typeof DateSearch>[0]['d'] }) =>
  renderToStaticMarkup(createElement(DateSearch, { from: '', to: '', min: '', ...props }));

describe('the date search', () => {
  it('names no single pickup place on the home page, where every car has its own', () => {
    expect(render({ d: ms })).toContain('Tertera pada setiap kereta');
    expect(render({ d: en })).toContain('Shown on each car');
  });

  it('names the car\'s own area when searching for one car', () => {
    const html = render({ d: en, pickupArea: 'Seksyen 9, Bangi', car: 'c1' });
    expect(html).toContain('Seksyen 9, Bangi');
    expect(html).not.toContain('Shown on each car');
  });
});
