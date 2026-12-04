import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { DateSearch } from '@/components/DateSearch';
import { getSessionUser } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/server';
import { SiteHeader } from '@/components/SiteChrome';
import { describePolicy } from '@/lib/cancellation-rules';
import { defaultPeriod, getPublicCar, getQuote, readPeriod } from '@/lib/catalogue';
import { fmt } from '@/lib/i18n/config';
import { getI18n } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { priceBreakdown } from '@/lib/pricing';
import { getLaunchStatus, getSettings, localized } from '@/lib/settings';
import { formatDateTime } from '@/lib/time';
import { CheckoutForm } from './CheckoutForm';

export async function generateMetadata(): Promise<Metadata> {
  const { d } = await getI18n();
  return { title: d.book.metaTitle, robots: { index: false } };
}

function Message({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="card mt-4">
      <h1 className="h-display text-3xl">{title}</h1>
      <p className="mt-3 leading-relaxed">{body}</p>
      {children}
    </div>
  );
}

export default async function BookPage({ searchParams }: PageProps<'/book'>) {
  const params = await searchParams;
  const { locale, d } = await getI18n();
  const carId = typeof params.car === 'string' ? params.car : '';
  // Links from before cars were listed one by one (?model=) and requests with no car go to the car list.
  if (!carId) redirect('/');
  const [found, settings, launch] = await Promise.all([getPublicCar(carId), getSettings(), getLaunchStatus()]);
  const defaults = defaultPeriod(settings.lead_time_hours);
  const period = readPeriod(params);
  const car = found?.car ?? null;
  const communityClosed = !!car?.is_community && !settings.community_bookings_enabled;

  const search = car && (
    <DateSearch
      d={d}
      pickupArea={car.area}
      from={period?.from ?? defaults.from}
      to={period?.to ?? defaults.to}
      min={defaults.min}
      car={car.id}
      className="mt-5"
    />
  );

  let body: React.ReactNode;

  if (!found || !car) {
    // Cars that are not listed (or do not exist) can never reach a quote or a payment link.
    body = (
      <Message title={d.book.notBookableTitle} body={d.book.notBookableBody}>
        <Link href="/#fleet" className="btn mt-5">{d.home.fleetTitle}</Link>
      </Message>
    );
  } else if (communityClosed) {
    body = (
      <Message title={d.cars.communityOpeningSoon} body={d.cars.communityOpeningSoonBody}>
        <Link href="/#fleet" className="btn mt-5">{d.home.fleetTitle}</Link>
      </Message>
    );
  } else if (!launch.bookingsOpen) {
    body = <Message title={d.book.closedTitle} body={d.book.closedBody} />;
  } else if (!period) {
    body = (
      <>
        <Message title={d.book.pickDatesTitle} body={d.book.pickDatesBody} />
        {search}
      </>
    );
  } else {
    const user = await getSessionUser();
    const result = await getQuote(car.id, period, user?.id ?? null);
    if (!result.ok) {
      const text = fmt((d.errors as Record<string, string>)[result.code] ?? d.errors.generic, {
        hours: settings.lead_time_hours,
        days: settings.max_rental_days,
      });
      body = (
        <>
          <Message title={d.home.datesInvalidTitle} body={text} />
          {search}
        </>
      );
    } else if (!result.available) {
      body = (
        <>
          <Message title={d.book.unavailableTitle} body={fmt(d.book.unavailableBody, { model: car.model_name })} />
          {search}
        </>
      );
    } else {
      const { quote } = result;
      const price = priceBreakdown(quote);
      const profile = user
        ? (await createServiceClient().from('profiles').select('full_name, phone').eq('id', user.id).maybeSingle()).data
        : null;
      const returnTo = `/book?car=${car.id}&from=${period.from}&to=${period.to}`;
      const deadline = new Date(period.start.getTime() - settings.verification_deadline_hours * 3600_000);
      const terms = localized(settings, 'cancellation_terms', locale);
      // How this car is booked comes from the server's quote: paid at once, or a request the host answers first.
      const byRequest = quote.booking_mode === 'request';
      body = (
        <div className="mt-4 grid gap-5 lg:grid-cols-[1.15fr_1fr] lg:items-start">
          <div className="space-y-5">
            <section className="card" aria-labelledby="summary-title">
              <div className="flex items-center gap-4">
                <Image
                  src={found.photos[0]}
                  alt=""
                  width={160}
                  height={90}
                  unoptimized
                  className={car.cover_photo_path ? 'aspect-[16/10] w-28 shrink-0 rounded-xl object-cover sm:w-36' : 'h-auto w-28 shrink-0 object-contain sm:w-36'}
                />
                <div>
                  <h1 id="summary-title" className="h-display text-2xl sm:text-3xl">{car.model_name}</h1>
                  <p className="text-sm text-muted">
                    {fmt(d.common.seats, { n: car.seats })} · {car.transmission === 'manual' ? d.common.manual : d.common.automatic}
                  </p>
                  <p className="text-sm text-muted">{fmt(d.cars.hostedBy, { host: car.host_first_name })}</p>
                </div>
              </div>
              <dl className="mt-3">
                <div className="row-line"><dt>{d.book.pickupAt}</dt><dd>{formatDateTime(period.start, locale)}</dd></div>
                <div className="row-line"><dt>{d.book.returnAt}</dt><dd>{formatDateTime(period.end, locale)}</dd></div>
                <div className="row-line"><dt>{d.book.pickupArea}</dt><dd>{car.area}</dd></div>
              </dl>
              <p className="field-hint">{d.book.pickupAreaNote}</p>
              <Link href={`/book?car=${car.id}`} className="btn-plain -ml-2 mt-1 text-sm underline">{d.book.changeDates}</Link>
            </section>

            <section className="card" aria-labelledby="quote-title">
              <h2 id="quote-title" className="text-xl font-bold tracking-tight">{d.book.quoteTitle}</h2>
              <dl>
                <div className="row-line">
                  <dt>{fmt(d.book.rentalLine, { days: quote.days, rate: formatRM(quote.daily_rate_sen) })}</dt>
                  <dd data-testid="rental">{formatRM(price.rental)}</dd>
                </div>
                {price.serviceFee > 0 && (
                  <div className="row-line">
                    <dt>{fmt(d.book.serviceFeeLine, { pct: quote.service_fee_pct })}</dt>
                    <dd data-testid="service-fee">{formatRM(price.serviceFee)}</dd>
                  </div>
                )}
                {price.deposit > 0 && (
                  <div className="row-line">
                    <dt>
                      {d.book.depositLine}
                      <span className="mt-1 block text-sm text-muted">{d.book.depositNote}</span>
                    </dt>
                    <dd data-testid="deposit">{formatRM(price.deposit)}</dd>
                  </div>
                )}
                <div className="row-line border-b-0 bg-mist/60 px-3">
                  <dt>
                    <strong>{byRequest ? d.bookingRequest.payLater : d.book.payNow}</strong>
                    <span className="block text-sm text-muted">{byRequest ? d.bookingRequest.payLaterNote : d.book.payNowNote}</span>
                  </dt>
                  <dd className="text-xl" data-testid="pay-now">{formatRM(price.total)}</dd>
                </div>
              </dl>
              <p className="notice mt-2 text-sm">{d.book.roundingNote}</p>
            </section>

            <section className="card" aria-labelledby="terms-title">
              <h2 id="terms-title" className="text-xl font-bold tracking-tight">{d.book.beforeYouPay}</h2>
              <h3 className="mt-3 font-bold">{d.book.verificationTitle}</h3>
              <p className="mt-1 text-sm leading-relaxed">{d.book.verificationBody}</p>
              <p className="mt-1 text-sm leading-relaxed font-semibold">
                {fmt(d.book.verificationDeadline, { deadline: formatDateTime(deadline, locale), hours: settings.verification_deadline_hours })}
              </p>
              <h3 className="mt-4 font-bold">{d.book.cancellationTitle}</h3>
              {quote.cancellation_policy && (
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed" data-testid="cancellation-rule">
                  {describePolicy(quote.cancellation_policy, locale).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
              <p className="mt-2 text-sm leading-relaxed whitespace-pre-line">{terms || d.book.cancellationFallback}</p>
            </section>
          </div>

          {user ? (
            <section className="card lg:sticky lg:top-4" aria-labelledby="contact-title">
              <h2 id="contact-title" className="text-xl font-bold tracking-tight">{d.book.contactTitle}</h2>
              <p className="mt-1 mb-4 text-sm text-muted">{d.book.contactIntro}</p>
              <CheckoutForm
                vehicleId={car.id}
                from={period.from}
                to={period.to}
                amountLabel={formatRM(price.total)}
                holdMinutes={settings.hold_minutes}
                mode={byRequest ? 'request' : 'instant'}
                responseHours={settings.host_response_hours}
                paymentHours={settings.payment_window_hours}
                leadTimeHours={settings.lead_time_hours}
                maxDays={settings.max_rental_days}
                accountEmail={user.email}
                defaultName={profile?.full_name ?? ''}
                defaultPhone={profile?.phone ?? ''}
              />
            </section>
          ) : (
            <section className="card lg:sticky lg:top-4" aria-labelledby="account-title" data-testid="account-required">
              <h2 id="account-title" className="text-xl font-bold tracking-tight">{d.book.accountTitle}</h2>
              <p className="mt-1 mb-4 text-sm leading-relaxed text-muted">{d.book.accountBody}</p>
              <div className="flex flex-col gap-3">
                <Link href={`/sign-up?next=${encodeURIComponent(returnTo)}`} className="btn w-full">{d.book.signUpCta}</Link>
                <Link href={`/sign-in?next=${encodeURIComponent(returnTo)}`} className="btn btn-secondary w-full">{d.book.signInCta}</Link>
              </div>
            </section>
          )}
        </div>
      );
    }
  }

  return (
    <>
      <SiteHeader />
      <main className="container-page pb-6">
        <p className="text-sm font-bold tracking-[0.08em] text-muted uppercase">{d.book.title}</p>
        {body}
      </main>
    </>
  );
}
