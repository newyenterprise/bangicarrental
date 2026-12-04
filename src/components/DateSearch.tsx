import type { Dict } from '@/lib/i18n/ms';

/**
 * Pickup / return date search. A plain GET form, so it works without
 * JavaScript and the chosen dates live in the URL (and survive a language switch).
 * With a `car` it goes to that car's booking page; without one it narrows the
 * cars on the home page to those free for the dates. Each car is picked up in its own
 * host's area, so the home page names no one place for all of them.
 */
export function DateSearch({
  d,
  pickupArea,
  from,
  to,
  min,
  car,
  keep,
  stacked = false,
  id = 'search',
  className = '',
}: {
  d: Dict;
  /** The car's pickup area. Left out on the home page, where every car has its own. */
  pickupArea?: string;
  from: string;
  to: string;
  min: string;
  /** The car to book. Leave out to search all cars from the home page. */
  car?: string;
  /** Other query values to carry along, such as the car filters on the home page. */
  keep?: Record<string, string>;
  /** One narrow column (for a side panel) instead of the wide search bar. */
  stacked?: boolean;
  id?: string;
  className?: string;
}) {
  const layout = stacked
    ? 'grid grid-cols-1 gap-3'
    : 'grid grid-cols-2 items-end gap-3 rounded-[18px] border border-[#dce1d8] bg-white p-4 shadow-[0_7px_20px_#173e2710] md:grid-cols-[1fr_1.4fr_1.4fr_auto] md:gap-4 md:p-[18px]';
  return (
    <form id={id} action={car ? '/book' : '/#fleet'} method="get" className={`${layout} ${className}`}>
      {car && <input type="hidden" name="car" value={car} />}
      {Object.entries(keep ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <div className={stacked ? '' : 'col-span-2 md:col-span-1 md:pb-2'}>
        <small className={`mr-2 text-muted ${stacked ? '' : 'md:mb-2 md:block'}`}>{d.home.pickupLocation}</small>
        <strong>⌖ {pickupArea ?? d.home.pickupEachCar}</strong>
      </div>
      <label className={stacked ? '' : 'col-span-2 sm:col-span-1'}>
        <span className="field-label">{d.home.pickup}</span>
        <input className="field-input" type="datetime-local" name="from" defaultValue={from} min={min} step={900} required />
      </label>
      <label className={stacked ? '' : 'col-span-2 sm:col-span-1'}>
        <span className="field-label">{d.home.dropoff}</span>
        <input className="field-input" type="datetime-local" name="to" defaultValue={to} min={min} step={900} required />
      </label>
      <button type="submit" className={`btn ${stacked ? '' : 'col-span-2 md:col-span-1'}`}>
        {d.home.checkDates} <span aria-hidden>→</span>
      </button>
    </form>
  );
}
