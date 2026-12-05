import Image from 'next/image';
import Link from 'next/link';
import { DateSearch } from '@/components/DateSearch';
import { SiteHeader } from '@/components/SiteChrome';
import { carImage, defaultPeriod, getPublicModels, listPublicCars, readPeriod, type CarFilters, type PublicCar } from '@/lib/catalogue';
import { fmt } from '@/lib/i18n/config';
import { getI18n } from '@/lib/i18n/server';
import { mapsMode } from '@/lib/maps';
import { formatRM } from '@/lib/money';
import { getLaunchStatus, getSettings } from '@/lib/settings';
import { formatDateTime } from '@/lib/time';
import { placesAllowed } from '@/lib/trip';

type Query = Record<string, string | string[] | undefined>;

/** A whole number from the query string within [min, max], or undefined. */
function wholeNumber(value: string | string[] | undefined, min: number, max: number): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,6}$/.test(value)) return undefined;
  const n = Number(value);
  return n >= min && n <= max ? n : undefined;
}

export default async function HomePage({ searchParams }: PageProps<'/'>) {
  const params: Query = await searchParams;
  const { locale, d } = await getI18n();
  const [models, settings, launch, placesReady] = await Promise.all([getPublicModels(), getSettings(), getLaunchStatus(), placesAllowed()]);
  // KLIA and an address are offered only while the agreement names the places (and an address only while the map
  // service is set up), as on the car and book pages: until then their filters are neither shown nor applied.
  const kliaFilter = placesReady;
  const deliveryFilter = placesReady && mapsMode() !== 'off';
  const defaults = defaultPeriod(settings.lead_time_hours);
  const hero = models.find((m) => m.status === 'bookable') ?? models[0];
  const period = readPeriod(params);

  // Filters come from the query string, so a filtered view can be shared and survives a language switch.
  const model = typeof params.type === 'string' ? models.find((m) => m.slug === params.type) : undefined;
  const maxRate = wholeNumber(params.max, 1, 100_000);
  const filters: CarFilters = {
    modelId: model?.id,
    seats: wholeNumber(params.seats, 1, 20),
    transmission: params.transmission === 'automatic' || params.transmission === 'manual' ? params.transmission : undefined,
    maxRateSen: maxRate === undefined ? undefined : maxRate * 100,
    klia: kliaFilter && params.klia === '1' ? true : undefined,
    delivery: deliveryFilter && params.delivery === '1' ? true : undefined,
  };
  const filtered = Object.values(filters).some((value) => value !== undefined);
  // Every listed car, so the filter only offers choices that exist and car types with no car can show as coming soon.
  const everyCar = await listPublicCars({}, null);
  const cars: PublicCar[] = filtered || period ? await listPublicCars(filters, period) : everyCar;
  const typesWithCars = new Set(everyCar.map((car) => car.model_id));
  const typeOptions = models.filter((m) => typesWithCars.has(m.id));
  const seatOptions = [...new Set(everyCar.map((car) => car.seats))].sort((a, b) => a - b);
  const comingSoon = filtered ? [] : models.filter((m) => !typesWithCars.has(m.id));
  const kept: Record<string, string> = {};
  if (model) kept.type = model.slug;
  if (filters.seats) kept.seats = String(filters.seats);
  if (filters.transmission) kept.transmission = filters.transmission;
  if (maxRate) kept.max = String(maxRate);
  if (filters.klia) kept.klia = '1';
  if (filters.delivery) kept.delivery = '1';
  const dates = period ? `from=${encodeURIComponent(period.from)}&to=${encodeURIComponent(period.to)}` : '';

  return (
    <>
      <SiteHeader showSectionLinks />
      <main className="container-page">
        <section className="relative isolate mt-2 flex min-h-[355px] items-center overflow-hidden rounded-[26px] bg-sage px-[6%] pt-7 pb-[190px] sm:px-[5%] sm:py-10">
          <div className="absolute right-[4%] -bottom-[10%] -z-20 aspect-square w-[44%] rounded-full bg-sun sm:top-[14%] sm:bottom-auto sm:w-[39%]" aria-hidden />
          <div className="absolute -right-[8%] -bottom-6 -z-10 h-[100px] w-[63%] -rotate-[8deg] bg-sage-deep" aria-hidden />
          <div className="max-w-full sm:max-w-[47%]">
            <span className="text-xs font-bold tracking-[0.08em]">
              <i className="mr-2 inline-block h-[9px] w-[9px] rounded-full bg-[#ed8c36]" aria-hidden />
              {d.home.location}
            </span>
            <h1 className="h-display my-4 text-[clamp(42px,5.2vw,76px)] tracking-[-0.065em] sm:my-5">
              {d.home.heroLine1}
              <br />
              <em className="font-serif font-normal text-leaf italic">{d.home.heroLine2}</em>
            </h1>
            <p className="max-w-[90%] leading-relaxed sm:max-w-[350px]">{d.home.heroBody}</p>
          </div>
          {hero && (
            <Image
              src={hero.image_url}
              alt={hero.name}
              width={640}
              height={360}
              priority
              unoptimized
              className="absolute right-[4%] bottom-[3%] max-h-[172px] w-[78%] object-contain mix-blend-multiply sm:right-[2%] sm:bottom-[9%] sm:max-h-none sm:w-1/2"
            />
          )}
        </section>

        <DateSearch
          d={d}
          from={period?.from ?? defaults.from}
          to={period?.to ?? defaults.to}
          keep={kept}
          min={defaults.min}
          className="relative mx-0 mt-3 mb-7 sm:mx-[3%] sm:-mt-4 sm:mb-10"
        />

        <section id="fleet" className="scroll-mt-6">
          <div className="flex flex-col items-start gap-1 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
            <h2 className="h-display text-[clamp(28px,3vw,40px)]">{d.home.fleetTitle}</h2>
            <small className="text-muted">{d.home.imageCaption}</small>
          </div>
          <form action="/#fleet" method="get" className="card mt-4 grid grid-cols-2 items-end gap-3 md:grid-cols-[1fr_1fr_1fr_1fr_auto]" aria-label={d.cars.filterTitle}>
            {period && <input type="hidden" name="from" value={period.from} />}
            {period && <input type="hidden" name="to" value={period.to} />}
            <label>
              <span className="field-label">{d.cars.filterType}</span>
              <select name="type" defaultValue={model?.slug ?? ''} className="field-input">
                <option value="">{d.cars.filterAny}</option>
                {typeOptions.map((m) => (
                  <option key={m.id} value={m.slug}>{m.name}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="field-label">{d.cars.filterSeats}</span>
              <select name="seats" defaultValue={filters.seats ? String(filters.seats) : ''} className="field-input">
                <option value="">{d.cars.filterAny}</option>
                {seatOptions.map((n) => (
                  <option key={n} value={n}>{fmt(d.cars.filterSeatsAtLeast, { n })}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="field-label">{d.cars.filterTransmission}</span>
              <select name="transmission" defaultValue={filters.transmission ?? ''} className="field-input">
                <option value="">{d.cars.filterAny}</option>
                <option value="automatic">{d.common.automatic}</option>
                <option value="manual">{d.common.manual}</option>
              </select>
            </label>
            <label>
              <span className="field-label">{d.cars.filterMaxPrice}</span>
              <input name="max" type="number" inputMode="numeric" min={1} max={100000} step={1} defaultValue={maxRate ?? ''} className="field-input" />
            </label>
            {(kliaFilter || deliveryFilter) && (
              <div className="col-span-2 flex flex-wrap items-center gap-x-5 md:order-last md:col-span-5">
                {kliaFilter && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-semibold">
                    <input type="checkbox" name="klia" value="1" defaultChecked={!!filters.klia} className="h-5 w-5 accent-[#195642]" />
                    {d.cars.filterKlia}
                  </label>
                )}
                {deliveryFilter && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-semibold">
                    <input type="checkbox" name="delivery" value="1" defaultChecked={!!filters.delivery} className="h-5 w-5 accent-[#195642]" />
                    {d.cars.filterDelivery}
                  </label>
                )}
              </div>
            )}
            <div className="col-span-2 flex flex-wrap items-center gap-2 md:col-span-1">
              <button type="submit" className="btn btn-secondary btn-sm">{d.cars.filterApply}</button>
              {(filtered || period) && (
                <Link href="/#fleet" className="btn-plain text-sm underline">{d.cars.filterClear}</Link>
              )}
            </div>
          </form>
          {period && (
            <p className="mt-3 text-sm text-muted" data-testid="search-note">
              {fmt(d.cars.searchNote, { from: formatDateTime(period.start, locale), to: formatDateTime(period.end, locale) })}
            </p>
          )}

          <div className="my-5 grid grid-cols-1 gap-[18px] sm:grid-cols-2 lg:grid-cols-3">
            {cars.map((car) => {
              const communityClosed = car.is_community && !settings.community_bookings_enabled;
              const bookable = launch.bookingsOpen && !communityClosed;
              const image = carImage(car, models);
              const isPhoto = !!car.cover_photo_path;
              const state = !bookable ? 'soon' : car.available === null ? 'open' : car.available ? 'free' : 'busy';
              const tagText = {
                soon: communityClosed ? d.cars.communityOpeningSoon : d.home.openingSoon,
                open: d.home.open,
                free: d.home.availableForDates,
                busy: d.home.unavailableForDates,
              }[state];
              return (
                <article key={car.id} className="card flex flex-col" data-testid={`car-${car.id}`}>
                  <div className="flex flex-wrap gap-2">
                    <span className={`tag ${state === 'open' || state === 'free' ? 'tag-live' : state === 'busy' ? 'tag-warn' : ''}`}>{tagText}</span>
                    {car.is_community && <span className="tag">{d.cars.communityTag}</span>}
                  </div>
                  <div className="my-2 flex h-[150px] items-center justify-center overflow-hidden rounded-xl">
                    <Image
                      src={image}
                      alt={car.model_name}
                      width={400}
                      height={225}
                      unoptimized
                      className={isPhoto ? 'h-full w-full object-cover' : 'max-h-[95%] w-auto max-w-full object-contain'}
                    />
                  </div>
                  <h3 className="mb-1 text-[23px] font-bold tracking-[-1px]">
                    <Link href={`/cars/${car.id}${dates ? `?${dates}` : ''}`} className="hover:underline">{car.model_name}</Link>
                  </h3>
                  <p className="text-sm text-muted">
                    {fmt(d.common.seats, { n: car.seats })} · {car.transmission === 'manual' ? d.common.manual : d.common.automatic}
                    {car.model_year ? ` · ${car.model_year}` : ''}
                  </p>
                  <p className="mt-1 text-sm">
                    <span aria-hidden>⌖</span> {car.area} · {fmt(d.cars.hostedBy, { host: car.host_first_name })}
                  </p>
                  <div className="mt-4 flex min-h-[53px] flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-3">
                    <strong>
                      {formatRM(car.daily_rate_sen)} <small className="font-normal text-muted">{d.common.perDay}</small>
                    </strong>
                    {state === 'free' ? (
                      <Link href={`/book?car=${car.id}&${dates}`} className="btn btn-sm">
                        {d.cars.bookCar} <span aria-hidden>→</span>
                      </Link>
                    ) : (
                      <Link href={`/cars/${car.id}${dates ? `?${dates}` : ''}`} className={`btn btn-sm ${state === 'open' ? '' : 'btn-secondary'}`}>
                        {state === 'open' ? d.home.chooseDates : d.cars.viewCar} <span aria-hidden>→</span>
                      </Link>
                    )}
                  </div>
                </article>
              );
            })}
            {comingSoon.map((m) => (
              <article key={m.id} className="card flex flex-col" data-testid={`model-${m.slug}`}>
                <div>
                  <span className="tag">{m.status === 'bookable' ? d.home.openingSoon : d.home.planned}</span>
                </div>
                <div className="flex h-[150px] items-center justify-center">
                  <Image src={m.image_url} alt={m.name} width={400} height={225} unoptimized className="max-h-[95%] w-auto max-w-full object-contain" />
                </div>
                <h3 className="mt-2 mb-1 text-[23px] font-bold tracking-[-1px]">{m.name}</h3>
                <p className="text-sm text-muted">
                  {fmt(d.common.seats, { n: m.seats })} · {m.transmission === 'manual' ? d.common.manual : d.common.automatic}
                </p>
                <div className="mt-4 flex min-h-[53px] items-center border-t border-line-soft pt-3">
                  <small className="text-muted">{m.status === 'bookable' ? d.home.openingSoon : d.home.notOpenYet}</small>
                </div>
              </article>
            ))}
          </div>
          {cars.length === 0 && comingSoon.length === 0 && (
            <p className="notice my-5" data-testid="no-cars">{filtered || period ? d.cars.noMatch : d.cars.noCarsYet}</p>
          )}
        </section>

        <section id="how" className="my-6 scroll-mt-6 rounded-2xl bg-mist p-6">
          <h2 className="h-display text-[clamp(28px,3vw,40px)]">{d.home.howTitle}</h2>
          <p className="mt-4 max-w-3xl leading-relaxed">{d.home.howBody}</p>
          <ol className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[d.home.step1, d.home.step2, d.home.step3, d.home.step4].map((step, index) => (
              <li key={step} className="flex items-start gap-3 rounded-xl bg-white/70 p-3">
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-green text-sm font-bold text-white" aria-hidden>
                  {index + 1}
                </span>
                <span className="text-sm leading-snug font-semibold">{step}</span>
              </li>
            ))}
          </ol>
        </section>
      </main>
    </>
  );
}
