import { cache } from 'react';
import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DateSearch } from '@/components/DateSearch';
import { SiteHeader } from '@/components/SiteChrome';
import { describePolicy, isPresetName, policyFor, validatePresets } from '@/lib/cancellation-rules';
import { defaultPeriod, getPublicCar, readPeriod } from '@/lib/catalogue';
import { fmt } from '@/lib/i18n/config';
import { getI18n } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { mapsMode } from '@/lib/maps';
import { getLaunchStatus, getSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/server';
import { placesAllowed } from '@/lib/trip';
import { effectiveOptions } from '@/lib/trip-rules';

// Read once per request: the metadata and the page both need the car.
const loadCar = cache(getPublicCar);

export async function generateMetadata({ params }: PageProps<'/cars/[id]'>): Promise<Metadata> {
  const { id } = await params;
  const { d } = await getI18n();
  const found = await loadCar(id);
  if (!found) return { title: d.common.notFoundTitle, robots: { index: false } };
  const { car } = found;
  const values = { model: car.model_name, area: car.area, host: car.host_first_name, price: formatRM(car.daily_rate_sen) };
  return { title: fmt(d.cars.metaTitle, values), description: fmt(d.cars.metaDescription, values) };
}

export default async function CarPage({ params, searchParams }: PageProps<'/cars/[id]'>) {
  const { id } = await params;
  const query = await searchParams;
  const found = await loadCar(id);
  if (!found) notFound();
  const { car, photos } = found;
  const { locale, d } = await getI18n();
  const [settings, launch] = await Promise.all([getSettings(), getLaunchStatus()]);
  const defaults = defaultPeriod(settings.lead_time_hours);
  const period = readPeriod(query);
  const communityClosed = car.is_community && !settings.community_bookings_enabled;
  const hasPhotos = !!car.cover_photo_path;
  const description = (locale === 'en' ? car.description_en || car.description_ms : car.description_ms || car.description_en).trim();
  // What comes on top of the daily rate, so the price is no surprise at the quote.
  const extras = [
    settings.renter_fee_pct > 0 ? fmt(d.cars.extraFee, { pct: settings.renter_fee_pct }) : '',
    car.deposit_sen > 0 ? fmt(d.cars.extraDeposit, { amount: formatRM(car.deposit_sen) }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  // The rule a booking of this car would be made under now: the car's preset with the settings' numbers. And how it is booked.
  const { data: preset } = await createServiceClient().from('vehicles').select('cancellation_preset, booking_mode').eq('id', car.id).maybeSingle();
  const presets = validatePresets(settings.cancellation_presets);
  const cancellation =
    presets && isPresetName(preset?.cancellation_preset) ? describePolicy(policyFor(preset.cancellation_preset, presets), locale) : [];
  const transmission = car.transmission === 'manual' ? d.common.manual : d.common.automatic;
  // The places the car offers besides the host's own, at what a quote would charge: the lower of the car's value and the cap.
  // Shown only while the agreement names the places (as the booking page offers them), and delivery only while Google
  // Maps is set up to find the renter's address.
  const options = effectiveOptions(car, settings);
  const allowed = options.kliaEnabled || options.deliveryEnabled ? await placesAllowed() : false;
  const places = [
    options.kliaEnabled && allowed ? fmt(d.cars.placeKlia, { amount: formatRM(options.kliaFeeSen) }) : '',
    options.deliveryEnabled && allowed && mapsMode() !== 'off'
      ? fmt(d.cars.placeDelivery, { base: formatRM(options.baseFeeSen), perKm: formatRM(options.perKmSen), km: options.maxKm })
      : '',
  ].filter(Boolean);

  return (
    <>
      <SiteHeader />
      <main className="container-page pb-8">
        <Link href="/#fleet" className="btn-plain -ml-2 text-sm underline">
          <span aria-hidden>←</span> {d.cars.allCars}
        </Link>

        <div className="mt-2 grid gap-5 lg:grid-cols-[1.25fr_1fr] lg:items-start">
          <section aria-label={car.model_name} className="lg:col-start-1">
            <div className="flex aspect-[16/10] items-center justify-center overflow-hidden rounded-[18px] bg-mist">
              <Image
                src={photos[0]}
                alt={fmt(d.cars.photoAlt, { model: car.model_name, n: 1 })}
                width={960}
                height={600}
                priority
                unoptimized
                className={hasPhotos ? 'h-full w-full object-cover' : 'max-h-[85%] w-auto max-w-[90%] object-contain'}
              />
            </div>
            {hasPhotos && photos.length > 1 && (
              <ul className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4" data-testid="car-photos">
                {photos.slice(1).map((url, index) => (
                  <li key={url} className="aspect-[4/3] overflow-hidden rounded-xl bg-mist">
                    <Image src={url} alt={fmt(d.cars.photoAlt, { model: car.model_name, n: index + 2 })} width={320} height={240} unoptimized className="h-full w-full object-cover" />
                  </li>
                ))}
              </ul>
            )}
            {!hasPhotos && <p className="field-hint">{d.cars.modelImageNote}</p>}
          </section>

          <aside className="card lg:sticky lg:top-4 lg:col-start-2 lg:row-span-2 lg:row-start-1" aria-labelledby="car-title">
            <div className="flex flex-wrap gap-2">
              {car.is_community && <span className="tag">{d.cars.communityTag}</span>}
            </div>
            <h1 id="car-title" className="h-display mt-2 text-3xl sm:text-4xl">{car.model_name}</h1>
            <p className="mt-1 text-sm text-muted">
              {fmt(d.common.seats, { n: car.seats })} · {transmission}
              {car.model_year ? ` · ${car.model_year}` : ''}
            </p>
            <p className="mt-1 text-sm" data-testid="car-host">
              <span aria-hidden>⌖</span> {car.area} · {fmt(d.cars.hostedBy, { host: car.host_first_name })}
            </p>

            <dl className="mt-3">
              <div className="row-line">
                <dt>{d.book.rate}</dt>
                <dd className="text-xl" data-testid="car-rate">
                  {formatRM(car.daily_rate_sen)} <small className="font-normal text-muted">{d.common.perDay}</small>
                </dd>
              </div>
            </dl>
            {extras && <p className="mt-2 text-sm text-muted" data-testid="car-price-extras">{extras}</p>}
            {preset?.booking_mode === 'request' && (
              <p className="notice mt-3 text-sm font-semibold" data-testid="car-request-first">{d.cars.requestFirst}</p>
            )}

            {communityClosed ? (
              <div className="notice mt-4" data-testid="opening-soon">
                <strong className="block">{d.cars.communityOpeningSoon}</strong>
                <span className="text-sm">{d.cars.communityOpeningSoonBody}</span>
              </div>
            ) : !launch.bookingsOpen ? (
              <div className="notice mt-4" data-testid="opening-soon">
                <strong className="block">{d.book.closedTitle}</strong>
                <span className="text-sm">{d.book.closedBody}</span>
              </div>
            ) : (
              <div className="mt-4">
                <h2 className="mb-2 text-lg font-bold tracking-tight">{d.cars.datesTitle}</h2>
                <DateSearch
                  d={d}
                  pickupArea={car.area}
                  from={period?.from ?? defaults.from}
                  to={period?.to ?? defaults.to}
                  min={defaults.min}
                  car={car.id}
                  stacked
                />
              </div>
            )}
          </aside>
          <div className="space-y-5 lg:col-start-1 lg:row-start-2">
            {description && (
              <section className="card" aria-labelledby="about-title">
                <h2 id="about-title" className="text-xl font-bold tracking-tight">{d.cars.about}</h2>
                <p className="mt-2 leading-relaxed whitespace-pre-line">{description}</p>
              </section>
            )}

            <section className="card" aria-labelledby="details-title">
              <h2 id="details-title" className="text-xl font-bold tracking-tight">{d.cars.details}</h2>
              <dl className="mt-1">
                <div className="row-line"><dt>{d.cars.filterSeats}</dt><dd>{car.seats}</dd></div>
                <div className="row-line"><dt>{d.cars.filterTransmission}</dt><dd>{transmission}</dd></div>
                {car.model_year && <div className="row-line"><dt>{d.cars.year}</dt><dd>{car.model_year}</dd></div>}
                {car.colour && <div className="row-line border-b-0"><dt>{d.cars.colour}</dt><dd>{car.colour}</dd></div>}
              </dl>
            </section>

            <section className="card" aria-labelledby="pickup-title">
              <h2 id="pickup-title" className="text-xl font-bold tracking-tight">{d.cars.pickupTitle}</h2>
              <dl className="mt-1">
                <div className="row-line"><dt>{d.book.pickupArea}</dt><dd data-testid="car-area">{car.area}</dd></div>
              </dl>
              <p className="field-hint">{d.cars.pickupAreaNote}</p>
              {places.length > 0 && (
                <ul className="mt-3 space-y-1 text-sm font-semibold" data-testid="car-places">
                  {places.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
              <ul className="mt-3 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                <li>{fmt(d.cars.ruleLead, { hours: settings.lead_time_hours })}</li>
                <li>{fmt(d.cars.ruleMaxDays, { days: settings.max_rental_days })}</li>
                <li>{fmt(d.cars.ruleVerify, { hours: settings.verification_deadline_hours })}</li>
              </ul>
            </section>

            {cancellation.length > 0 && (
              <section className="card" aria-labelledby="cancellation-title">
                <h2 id="cancellation-title" className="text-xl font-bold tracking-tight">{d.cars.cancellationTitle}</h2>
                <ul className="mt-3 list-disc space-y-1 pl-5 text-sm leading-relaxed" data-testid="car-cancellation">
                  {cancellation.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      </main>
    </>
  );
}
