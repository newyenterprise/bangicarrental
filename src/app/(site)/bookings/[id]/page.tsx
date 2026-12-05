import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { SiteHeader } from '@/components/SiteChrome';
import { DriverStatusTag, StatusTags } from '@/components/renter/StatusTags';
import { ensureAgreementCurrent, getCurrentAgreement } from '@/lib/agreements';
import { requireUser } from '@/lib/auth';
import { computeBookingState, licenceCovers, timeLeft, type NextAction } from '@/lib/booking-state';
import { previewCancellation } from '@/lib/cancellation';
import { describePolicy, renterMayCancel } from '@/lib/cancellation-rules';
import { cancelAllowedFrom, deadlineAppliesToRenter, renterTurnSince, verificationDeadline, type QueuedReminder } from '@/lib/deadline-rules';
import { lastMoveOf } from '@/lib/deadlines';
import { depositLeft } from '@/lib/deposit';
import { MAX_BOOKING_DRIVERS, listAccountDrivers, listBookingDrivers } from '@/lib/drivers';
import { flightChangeOpen } from '@/lib/flights';
import { fmt } from '@/lib/i18n/config';
import { getI18n } from '@/lib/i18n/server';
import type { Dict } from '@/lib/i18n/ms';
import { pickupInstructionsFor } from '@/lib/host/rules';
import { formatRM } from '@/lib/money';
import { isCancelledRefund, waitingForTransfer as refundsWaitingForTransfer } from '@/lib/refunds';
import { depositStatusKey } from '@/lib/pricing';
import { UUID } from '@/lib/renter/data';
import { getLaunchStatus, getSettings, localized } from '@/lib/settings';
import { createServiceClient, createUserClient } from '@/lib/supabase/server';
import { formatDate, formatDateTime, toKlLocal } from '@/lib/time';
import { placeLabel, type PlaceKind } from '@/lib/trip-rules';
import type { Agreement, Booking, BookingRequest, DepositTransaction, DocumentRow, Payment, Refund } from '@/lib/types';
import { createDriver } from '@/app/(site)/account/drivers/actions';
import { CancelBooking } from './CancelBooking';
import { PayRequest } from './PayRequest';
import { DriverPicker } from './DriverPicker';
import { FlightForm } from './FlightForm';
import { RequestForms } from './RequestForms';

export async function generateMetadata(): Promise<Metadata> {
  const { d } = await getI18n();
  return { title: d.bookings.details, robots: { index: false } };
}

function nextCopy(d: Dict, next: NextAction): { title: string; body: string; cta?: string; tone: 'action' | 'wait' | 'done' | 'alert' } {
  const n = d.next;
  switch (next) {
    case 'payment_attention': return { title: n.paymentAttentionTitle, body: n.paymentAttentionBody, tone: 'alert' };
    case 'request_waiting': return { title: d.bookingRequest.waitingTitle, body: d.bookingRequest.waitingBody, tone: 'wait' };
    case 'request_accepted': return { title: d.bookingRequest.acceptedTitle, body: d.bookingRequest.acceptedBody, tone: 'action' };
    case 'request_processing': return { title: d.bookingRequest.processingTitle, body: d.bookingRequest.processingBody, tone: 'wait' };
    case 'request_declined': return { title: d.bookingRequest.declinedTitle, body: d.bookingRequest.declinedBody, tone: 'wait' };
    case 'request_lapsed': return { title: d.bookingRequest.lapsedTitle, body: d.bookingRequest.lapsedBody, tone: 'wait' };
    case 'request_unpaid': return { title: d.bookingRequest.unpaidTitle, body: d.bookingRequest.unpaidBody, tone: 'wait' };
    case 'unpaid': return { title: n.unpaidTitle, body: n.unpaidBody, tone: 'wait' };
    case 'cancelled': return { title: n.cancelledTitle, body: n.cancelledBody, tone: 'wait' };
    case 'details': return { title: n.detailsTitle, body: n.detailsBody, cta: n.detailsCta, tone: 'action' };
    case 'upload': return { title: n.uploadTitle, body: n.uploadBody, cta: n.uploadCta, tone: 'action' };
    case 'correct': return { title: n.correctTitle, body: n.correctBody, cta: n.correctCta, tone: 'alert' };
    case 'review': return { title: n.reviewTitle, body: n.reviewBody, tone: 'wait' };
    case 'licence': return { title: n.licenceTitle, body: n.licenceBody, cta: n.licenceCta, tone: 'alert' };
    case 'agreement_pending': return { title: n.agreementPendingTitle, body: n.agreementPendingBody, tone: 'wait' };
    case 'sign': return { title: n.signTitle, body: n.signBody, cta: n.signCta, tone: 'action' };
    case 'ready': return { title: n.readyTitle, body: n.readyBody, cta: n.readyCta, tone: 'done' };
    case 'active': return { title: n.activeTitle, body: n.activeBody, tone: 'done' };
    case 'completed': return { title: n.completedTitle, body: n.completedBody, tone: 'done' };
  }
}

export default async function BookingPage({ params, searchParams }: PageProps<'/bookings/[id]'>) {
  const { id } = await params;
  const { drivers: driversNotice, cancelled: justCancelled, requested: justRequested } = await searchParams;
  if (!UUID.test(id)) notFound();
  const user = await requireUser(`/bookings/${id}`);
  const { locale, d } = await getI18n();

  // Everything below is read with the renter's own session: RLS returns nothing for other people's bookings.
  const supabase = await createUserClient();
  const { data: bookingRow } = await supabase.from('bookings').select('*, vehicle_models(name, seats, transmission)').eq('id', id).maybeSingle();
  if (!bookingRow || bookingRow.renter_id !== user.id) notFound();
  const booking = bookingRow as Booking & { vehicle_models: { name: string; seats: number; transmission: string } | null };

  // Drivers belong to the account and are linked to the booking; read now that ownership is established.
  const [drivers, accountDrivers, agreements, payments, refunds, requests, deposits, settings] = await Promise.all([
    listBookingDrivers(id),
    listAccountDrivers(user.id),
    supabase.from('agreements').select('*').eq('booking_id', id).order('version', { ascending: false }).then((r) => (r.data ?? []) as Agreement[]),
    supabase.from('payments').select('*').eq('booking_id', id).eq('status', 'succeeded').order('paid_at').then((r) => (r.data ?? []) as Payment[]),
    supabase.from('refunds').select('*').eq('booking_id', id).order('created_at').then((r) => (r.data ?? []) as Refund[]),
    supabase.from('booking_requests').select('*').eq('booking_id', id).order('created_at', { ascending: false }).then((r) => (r.data ?? []) as BookingRequest[]),
    supabase.from('deposit_transactions').select('*').eq('booking_id', id).order('created_at').then((r) => (r.data ?? []) as DepositTransaction[]),
    getSettings(),
  ]);
  const { data: documentRows } = drivers.length
    ? await supabase.from('documents').select('*').in('driver_id', drivers.map((x) => x.id)).eq('status', 'active')
    : { data: [] };
  const documents = (documentRows ?? []) as DocumentRow[];

  let agreement = agreements.find((a) => a.status !== 'superseded') ?? null;
  let state = computeBookingState({ booking, drivers, documents, agreement });
  if (state.next === 'agreement_pending') {
    // Every driver is approved (for example, reused from an earlier booking) but no agreement exists yet.
    await ensureAgreementCurrent(id);
    agreement = await getCurrentAgreement(id);
    state = computeBookingState({ booking, drivers, documents, agreement });
  }
  // A refund of a Billplz or cash payment waits for the owner's bank transfer; the renter is asked for bank details if none are saved.
  // A refund the admin cancelled is no longer pending, so it stops showing as waiting.
  const waitingForTransfer = refundsWaitingForTransfer(refunds, payments);
  const hasBankDetails = waitingForTransfer.length
    ? !!(await supabase.from('renter_bank_details').select('user_id').eq('user_id', user.id).maybeSingle()).data
    : true;
  const copy = nextCopy(d, state.next);
  // A request's answer and payment deadlines, in place of the return time the other steps speak of.
  const deadlineAt =
    state.next === 'request_waiting' ? booking.host_respond_by : state.next === 'request_accepted' || state.next === 'request_unpaid' ? booking.pay_by : null;
  const copyArgs = { time: formatDateTime(deadlineAt ?? booking.ends_at, locale), amount: formatRM(booking.total_sen) };
  const left = deadlineAt && (state.next === 'request_waiting' || state.next === 'request_accepted') ? timeLeft(deadlineAt) : null;
  const requestEnded = state.next === 'request_declined' || state.next === 'request_lapsed' || state.next === 'request_unpaid';
  // FPX or card, when the site takes both; only an accepted request still to be paid asks.
  const payMethods = state.next === 'request_accepted' && booking.payment_status === 'unpaid' ? (await getLaunchStatus()).methods : [];
  const base = `/bookings/${id}`;
  const ctaHref =
    state.next === 'sign' ? `${base}/agreement` : state.next === 'ready' ? '#pickup' : state.driverId ? `/account/drivers/${state.driverId}?booking=${id}` : null;
  const open = booking.status === 'confirmed' && booking.rental_status === 'not_started';
  // The deadline the scheduled task enforces (with its 3 hours from a late payment, move or step that became the
  // renter's), and shown only while the renter still owes something (driver details, a correction or a signature).
  const deadline = verificationDeadline(
    new Date(booking.starts_at),
    new Date(booking.paid_at ?? booking.created_at),
    settings.verification_deadline_hours,
    // A move that cannot be read counts as none: the page still shows (lastMoveOf logs it).
    open ? await lastMoveOf(id) : null,
    renterTurnSince(state, drivers, agreement),
  );
  const showDeadline = open && deadlineAppliesToRenter(state, drivers);
  // The booking is cancelled only 3 hours after the renter was reminded of that deadline (cancelAllowedFrom, as the
  // scheduled task reads it): past a deadline reminded of late, the page shows that later time.
  const remindersRead = showDeadline
    ? await createServiceClient().from('email_outbox').select('dedupe_key, created_at').eq('booking_id', id).eq('template', 'verification_reminder')
    : null;
  const shownDeadline = remindersRead && !remindersRead.error ? (cancelAllowedFrom(id, deadline, (remindersRead.data ?? []) as QueuedReminder[]) ?? deadline) : deadline;
  // What cancelling now would give back, as cancelBooking works it out; only while the renter may still cancel it
  // themselves (a booking made before the cancellation rules is cancelled by the admin only, so it has no such section).
  const cancelPreview = renterMayCancel(booking) ? await previewCancellation(id, 'renter') : null;
  // The delivery fees go back in the same refund as the rental; shown on a line of their own, so the renter sees them come back in full.
  const cancelDeliverySen = cancelPreview?.ok ? Math.min(cancelPreview.refunds.rentalSen, cancelPreview.outcome.deliveryRefundSen) : 0;
  const cancelRentalSen = cancelPreview?.ok ? cancelPreview.refunds.rentalSen - cancelDeliverySen : 0;
  const paid = booking.payment_status === 'paid' || booking.payment_status === 'partially_refunded' || booking.payment_status === 'refunded';

  // Car details are private; fetched with the service role only now that ownership is established. Before the
  // booking is ready only the area is shown; the registration, exact address and instructions come after.
  const service = createServiceClient();
  const [{ data: car }, { data: handoverRows }, { data: photoRows }] = await Promise.all([
    service.from('vehicles').select('registration_no, area, address, pickup_instructions_ms, pickup_instructions_en, hosts(is_business)').eq('id', booking.vehicle_id).maybeSingle(),
    supabase.from('handovers').select('id, kind').eq('booking_id', id),
    service.from('handover_photos').select('id, handover_id').eq('booking_id', id).order('created_at'),
  ]);
  const pickupOpen = state.readyForPickup || booking.rental_status !== 'not_started';
  const registration = pickupOpen ? (car?.registration_no ?? '') : '';
  const address = pickupOpen ? (car?.address ?? '').trim() : '';
  // The settings' instructions are the default for the business's own cars only.
  const carHost = (Array.isArray(car?.hosts) ? car.hosts[0] : car?.hosts) as { is_business?: boolean } | null | undefined;
  const instructions = pickupInstructionsFor(car ?? null, !!carHost?.is_business, locale, localized(settings, 'pickup_instructions', locale));
  const photosOf = (kind: 'pickup' | 'return') => {
    const handover = (handoverRows ?? []).find((h) => h.kind === kind);
    return handover ? (photoRows ?? []).filter((p) => p.handover_id === handover.id) : [];
  };
  const handoverPhotos = [
    { kind: 'pickup' as const, label: d.bookings.pickupPhotos, photos: photosOf('pickup') },
    { kind: 'return' as const, label: d.bookings.returnPhotos, photos: photosOf('return') },
  ].filter((group) => group.photos.length > 0);
  const hours = localized(settings, 'operating_hours', locale);

  // Where the car is handed over each way. A booking made before places existed is at the host both ways, free.
  const pickupPlace: PlaceKind = booking.pickup_place ?? 'host';
  const returnPlace: PlaceKind = booking.return_place ?? 'host';
  const isKlia = (place: PlaceKind): place is 'klia_t1' | 'klia_t2' => place === 'klia_t1' || place === 'klia_t2';
  const placeText = (place: PlaceKind, own: string | null) => (place === 'address' ? (own ?? '') : placeLabel({ place }, locale));
  const deliverySen = (booking.pickup_fee_sen ?? 0) + (booking.return_fee_sen ?? 0);
  const flightEditable = flightChangeOpen(booking);
  // The meeting point of each KLIA terminal chosen, once each, in the renter's language (the other one when empty).
  const kliaMeetings = [...new Set([pickupPlace, returnPlace].filter(isKlia))].map((terminal) => ({
    terminal,
    text: (settings[`${terminal}_instructions_${locale}`] || settings[`${terminal}_instructions_${locale === 'ms' ? 'en' : 'ms'}`] || '').trim(),
  }));
  // The host's own address matters only for a leg at the host.
  const atHostAddress = pickupPlace === 'host' || returnPlace === 'host' ? address : '';

  const toneClass = { action: 'bg-sage', wait: 'bg-mist', done: 'bg-live', alert: 'bg-warn-soft' }[copy.tone];
  const steps: [string, 'done' | 'todo' | 'waiting'][] = [
    [d.bookings.stepPayment, paid ? 'done' : 'todo'],
    [d.bookings.stepDrivers, state.driversComplete && drivers.every((x) => x.status !== 'draft' && x.status !== 'correction_requested') ? 'done' : 'todo'],
    [d.bookings.stepVerification, state.allApproved ? 'done' : drivers.some((x) => x.status === 'submitted') ? 'waiting' : 'todo'],
    [d.bookings.stepAgreement, state.agreementSigned ? 'done' : 'todo'],
    [d.bookings.stepPickup, booking.rental_status !== 'not_started' ? 'done' : state.readyForPickup ? 'waiting' : 'todo'],
  ];
  const stepLabel = { done: d.bookings.done, todo: d.bookings.todo, waiting: d.bookings.waiting };
  const sum = (kind: DepositTransaction['kind']) => deposits.filter((x) => x.kind === kind).reduce((a, x) => a + x.amount_sen, 0);
  const depositLabel = d.bookings[depositStatusKey(booking.deposit_status, booking.deposit_online)];
  // Once the car is back, or the booking was cancelled, an online deposit is returned at its release time, or held
  // while a problem is checked. The admin's reason and the problem note are never shown here.
  const depositBack = booking.deposit_online && booking.deposit_status === 'collected' && (booking.rental_status === 'returned' || booking.status === 'cancelled');
  const depositToReturn = depositLeft(
    booking.deposit_sen,
    sum('deduction'),
    sum('returned'),
    refunds.filter((r) => r.purpose === 'deposit' && r.status === 'pending').reduce((a, r) => a + r.amount_sen, 0),
  );
  const requestStatus = { pending: d.request.pending, approved: d.request.approved, declined: d.request.declined };

  return (
    <>
      <SiteHeader />
      <main className="container-narrow space-y-5 py-4">
        <Link href="/bookings" className="btn-plain -ml-2 text-sm">
          <span aria-hidden>←</span>&nbsp;{d.bookings.title}
        </Link>

        <header>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h1 className="h-display text-3xl sm:text-4xl">{booking.vehicle_models?.name}</h1>
            <StatusTags booking={booking} d={d} ready={state.readyForPickup} />
          </div>
          <p className="mt-1 text-sm text-muted">
            {d.bookings.reference}: <strong className="text-ink" data-testid="reference">{booking.reference}</strong>
          </p>
        </header>

        <section className={`rounded-[20px] p-5 ${toneClass}`} aria-labelledby="next-title" data-testid={`next-${state.next}`}>
          <p className="text-xs font-bold tracking-[0.08em] uppercase">{d.bookings.nextStep}</p>
          <h2 id="next-title" className="h-display mt-1 text-2xl">{copy.title}</h2>
          <p className="mt-2 leading-relaxed">{fmt(copy.body, copyArgs)}</p>
          {left && (
            <p className="mt-2 text-sm font-semibold" data-testid="request-time-left">
              {fmt(d.bookingRequest.timeLeft, {
                left: left.hours > 0 ? fmt(d.bookingRequest.leftHours, { h: left.hours, m: left.minutes }) : fmt(d.bookingRequest.leftMinutes, { m: left.minutes }),
              })}
            </p>
          )}
          {state.next === 'request_accepted' && booking.payment_status === 'unpaid' && <PayRequest bookingId={id} amount={formatRM(booking.total_sen)} methods={payMethods} />}
          {requestEnded && (
            <Link href="/#fleet" className="btn btn-secondary mt-4 w-full sm:w-auto">{d.bookingRequest.findCar}</Link>
          )}
          {showDeadline && (
            <div className="mt-2 text-sm" data-testid="verification-deadline">
              <p className="font-semibold">{fmt(d.bookings.deadline, { deadline: formatDateTime(shownDeadline, locale) })}</p>
              <p className="mt-1">{d.bookings.deadlineMissed}</p>
            </div>
          )}
          {copy.cta && ctaHref && (
            <Link href={ctaHref} className="btn mt-4 w-full sm:w-auto">
              {copy.cta} <span aria-hidden>→</span>
            </Link>
          )}
        </section>

        {justRequested === '1' && state.next === 'request_waiting' && (
          <p role="status" className="notice font-semibold" data-testid="request-sent-notice">{d.bookingRequest.sent}</p>
        )}

        {justCancelled === '1' && booking.status === 'cancelled' && (
          <p role="status" className="notice font-semibold" data-testid="cancelled-notice">{d.cancelOwn.done}</p>
        )}

        {waitingForTransfer.map((r) => (
          <section key={r.id} className="notice notice-warn" role="status" data-testid="refund-waiting">
            <p className="font-semibold">{fmt(d.bank.refundWaiting, { amount: formatRM(r.amount_sen) })}</p>
            {!hasBankDetails && (
              <p className="mt-1 text-sm">
                {d.bank.refundNeedsDetails}{' '}
                <Link href="/account/bank" className="font-semibold underline" data-testid="refund-add-bank">{d.bank.refundAddDetails}</Link>
              </p>
            )}
          </section>
        ))}

        {booking.status === 'confirmed' && (
          <section className="card" aria-labelledby="progress-title">
            <h2 id="progress-title" className="text-lg font-bold">{d.bookings.progress}</h2>
            <ol className="mt-1">
              {steps.map(([label, status]) => (
                <li key={label} className="row-line last:border-b-0">
                  <span>{label}</span>
                  <span className={`tag ${status === 'done' ? 'tag-live' : status === 'waiting' ? 'tag-warn' : ''}`}>{stepLabel[status]}</span>
                </li>
              ))}
            </ol>
          </section>
        )}

        <section className="card" aria-labelledby="details-title">
          <h2 id="details-title" className="text-lg font-bold">{d.bookings.details}</h2>
          <dl className="mt-1">
            <div className="row-line"><dt>{d.bookings.vehicle}</dt><dd>{booking.vehicle_models?.name}</dd></div>
            <div className="row-line"><dt>{d.book.pickupAt}</dt><dd>{formatDateTime(booking.starts_at, locale)}</dd></div>
            <div className="row-line"><dt>{d.book.returnAt}</dt><dd>{formatDateTime(booking.ends_at, locale)}</dd></div>
            <div className="row-line border-b-0"><dt>{d.book.period}</dt><dd>{booking.days} {d.common.days}</dd></div>
          </dl>
        </section>

        <section id="places" className="card scroll-mt-4" aria-labelledby="places-title" data-testid="booking-places">
          <h2 id="places-title" className="text-lg font-bold">{d.places.title}</h2>
          <dl className="mt-1">
            <div className="row-line last:border-b-0">
              <dt>{d.places.pickupPlace}</dt>
              <dd className="text-right" data-testid="pickup-place">{placeText(pickupPlace, booking.pickup_address)}</dd>
            </div>
            {isKlia(pickupPlace) && booking.flight_number && (
              <div className="row-line last:border-b-0">
                <dt>{d.places.arrivingFlight}</dt>
                <dd className="text-right" data-testid="arriving-flight">
                  {booking.flight_number}
                  {booking.flight_arrives_at && <span className="block text-sm text-muted">{formatDateTime(booking.flight_arrives_at, locale)}</span>}
                </dd>
              </div>
            )}
            <div className="row-line last:border-b-0">
              <dt>{d.places.returnPlace}</dt>
              <dd className="text-right" data-testid="return-place">{placeText(returnPlace, booking.return_address)}</dd>
            </div>
            {isKlia(returnPlace) && booking.return_flight_number && (
              <div className="row-line last:border-b-0">
                <dt>{d.places.departingFlight}</dt>
                <dd className="text-right">{booking.return_flight_number}</dd>
              </div>
            )}
          </dl>
          {flightEditable && (
            <FlightForm
              bookingId={id}
              flightNumber={booking.flight_number ?? ''}
              arrivesAt={booking.flight_arrives_at ? toKlLocal(booking.flight_arrives_at) : ''}
              returnFlightNumber={booking.return_flight_number ?? ''}
              kliaReturn={isKlia(returnPlace)}
              max={toKlLocal(booking.starts_at)}
            />
          )}
        </section>

        <section className="card" aria-labelledby="charges-title">
          <h2 id="charges-title" className="text-lg font-bold">{d.bookings.charges}</h2>
          <dl className="mt-1">
            <div className="row-line last:border-b-0">
              <dt>
                {d.bookings.rentalCharge}
                <span className="block text-sm text-muted">
                  {paid && booking.paid_at ? fmt(d.bookings.paidOn, { date: formatDate(booking.paid_at, locale) }) : d.statuses.payment[booking.payment_status]}
                </span>
                {payments.filter((p) => p.receipt_url).map((p) => (
                  <a key={p.id} href={p.receipt_url!} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold underline">
                    {d.bookings.receipt}
                  </a>
                ))}
              </dt>
              <dd data-testid="rental-amount">{formatRM(booking.rental_total_sen)}</dd>
            </div>
            {booking.service_fee_sen > 0 && (
              <div className="row-line last:border-b-0">
                <dt>{fmt(d.bookings.serviceFee, { pct: booking.service_fee_pct })}</dt>
                <dd data-testid="service-fee-amount">{formatRM(booking.service_fee_sen)}</dd>
              </div>
            )}
            {deliverySen > 0 && (
              <div className="row-line last:border-b-0">
                <dt>
                  {d.places.delivery}
                  <span className="block text-sm text-muted">
                    {fmt(d.places.deliveryEach, { pickup: formatRM(booking.pickup_fee_sen ?? 0), return: formatRM(booking.return_fee_sen ?? 0) })}
                  </span>
                </dt>
                <dd data-testid="delivery-amount">{formatRM(deliverySen)}</dd>
              </div>
            )}
            <div className="row-line last:border-b-0">
              <dt>
                {d.bookings.deposit}
                <span className="block text-sm text-muted">{depositLabel}</span>
                {sum('deduction') > 0 && <span className="block text-sm text-muted">{fmt(d.bookings.depositDeducted, { amount: formatRM(sum('deduction')) })}</span>}
                {sum('returned') > 0 && <span className="block text-sm text-muted">{fmt(d.bookings.depositReturned, { amount: formatRM(sum('returned')) })}</span>}
                {depositBack && booking.deposit_hold && (
                  <span className="block text-sm font-semibold" data-testid="deposit-release">{d.bookings.depositBeingChecked}</span>
                )}
                {depositBack && !booking.deposit_hold && booking.deposit_release_at && depositToReturn > 0 && (
                  <span className="block text-sm font-semibold" data-testid="deposit-release">
                    {fmt(d.bookings.depositReturnOn, { amount: formatRM(depositToReturn), time: formatDateTime(booking.deposit_release_at, locale) })}
                  </span>
                )}
              </dt>
              <dd data-testid="deposit-amount">{formatRM(booking.deposit_sen)}</dd>
            </div>
            {/* A booking made before the deposit was paid online was charged its rental alone. */}
            {booking.deposit_online && (
              <div className="row-line last:border-b-0">
                <dt><strong>{d.bookings.totalPaid}</strong></dt>
                <dd data-testid="total-amount"><strong>{formatRM(booking.total_sen)}</strong></dd>
              </div>
            )}
            {refunds.filter((r) => !waitingForTransfer.includes(r)).map((r) => (
              <div key={r.id} className="row-line last:border-b-0">
                <dt className="text-sm">
                  {fmt(
                    r.status === 'succeeded'
                      ? d.request.refundDone
                      : isCancelledRefund(r)
                        ? d.request.refundCancelled
                        : r.status === 'failed'
                          ? d.request.refundFailed
                          : d.request.refundPending,
                    { amount: formatRM(r.amount_sen) },
                  )}
                  <span className="block text-muted">{formatDate(r.created_at, locale)}</span>
                </dt>
                <dd>{r.status === 'succeeded' ? `-${formatRM(r.amount_sen)}` : ''}</dd>
              </div>
            ))}
          </dl>
          {deposits.filter((x) => x.kind === 'deduction' && x.reason).length > 0 && (
            <ul className="mt-2 space-y-1 text-sm text-muted">
              {deposits.filter((x) => x.kind === 'deduction' && x.reason).map((x) => (
                <li key={x.id}>{formatRM(x.amount_sen)} · {x.reason}</li>
              ))}
            </ul>
          )}
        </section>

        {booking.status === 'confirmed' && (
          <section id="drivers" className="card scroll-mt-4" aria-labelledby="drivers-title">
            <h2 id="drivers-title" className="text-lg font-bold">{d.bookings.drivers}</h2>
            {driversNotice === 'saved' && <p role="status" className="notice mt-2 text-sm font-semibold">{d.bookings.driversSaved}</p>}
            {driversNotice === 'invalid' && <p role="alert" className="notice notice-danger mt-2 text-sm">{fmt(d.bookings.errDrivers, { max: MAX_BOOKING_DRIVERS })}</p>}
            {driversNotice === 'closed' && <p role="alert" className="notice notice-danger mt-2 text-sm">{d.bookings.errDriversClosed}</p>}
            <ul className="mt-2 space-y-3">
              {drivers.map((driver) => {
                const changeable = open && (driver.status === 'draft' || driver.status === 'correction_requested');
                return (
                  <li key={driver.id} className="rounded-xl border border-line-soft p-3" data-testid={`booking-driver-${driver.id}`}>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p>
                        <strong>{driver.full_name || (driver.is_primary ? d.bookings.primaryDriver : d.bookings.additionalDriver)}</strong>
                        <span className="block text-sm text-muted">{driver.is_primary ? d.bookings.primaryDriver : d.bookings.additionalDriver}</span>
                      </p>
                      <span className="flex flex-wrap gap-1.5">
                        <DriverStatusTag status={driver.status} d={d} />
                        {driver.status === 'approved' && !licenceCovers(driver, booking.ends_at) && <span className="tag tag-danger">{d.bookings.licenceShort}</span>}
                      </span>
                    </div>
                    {driver.status === 'correction_requested' && driver.correction_reason && (
                      <p className="notice notice-danger mt-2 text-sm whitespace-pre-line">{driver.correction_reason}</p>
                    )}
                    <Link href={`/account/drivers/${driver.id}?booking=${id}`} className={`btn btn-sm mt-3 ${changeable ? '' : 'btn-secondary'}`}>
                      {changeable ? d.bookings.editDriver : d.bookings.viewDriver}
                    </Link>
                  </li>
                );
              })}
            </ul>
            {open && (
              <>
                {/* Only worth showing once the account has someone besides the renter to choose. */}
                {accountDrivers.length > 1 && (
                  <DriverPicker
                    bookingId={id}
                    max={MAX_BOOKING_DRIVERS}
                    selected={drivers.map((x) => x.id)}
                    drivers={accountDrivers.map((x) => ({ id: x.id, name: x.full_name, isSelf: x.is_self, status: x.status }))}
                  />
                )}
                <form action={createDriver} className="mt-3">
                  <input type="hidden" name="booking" value={id} />
                  <button type="submit" className="btn-plain text-sm underline">+ {d.bookings.newDriver}</button>
                </form>
              </>
            )}
            <Link href="/account/drivers" className="btn-plain mt-2 text-sm underline">{d.bookings.myDrivers}</Link>
          </section>
        )}

        {agreement && (
          <section className="card" aria-labelledby="agreement-title">
            <h2 id="agreement-title" className="text-lg font-bold">{d.bookings.agreement}</h2>
            {agreement.status === 'signed' ? (
              <>
                <p className="mt-1 text-sm text-muted">
                  {fmt(d.agreement.version, { n: agreement.version })} · {fmt(d.bookings.agreementSigned, { date: formatDateTime(agreement.signed_at!, locale) })}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <a href={`/api/agreements/${agreement.id}/pdf`} className="btn btn-sm">{d.bookings.downloadAgreement}</a>
                  <Link href={`${base}/agreement`} className="btn btn-sm btn-secondary">{d.bookings.viewDriver}</Link>
                </div>
              </>
            ) : (
              <Link href={`${base}/agreement`} className="btn mt-3 w-full sm:w-auto">{d.next.signCta}</Link>
            )}
          </section>
        )}

        <section id="pickup" className="card scroll-mt-4" aria-labelledby="pickup-title">
          <h2 id="pickup-title" className="text-lg font-bold">{d.bookings.pickupTitle}</h2>
          {pickupOpen ? (
            <>
              <dl className="mt-1">
                <div className="row-line"><dt>{d.book.pickupAt}</dt><dd>{formatDateTime(booking.starts_at, locale)}</dd></div>
                {registration && <div className="row-line"><dt>{d.bookings.registration}</dt><dd>{registration}</dd></div>}
                {atHostAddress && (
                  <div className="row-line">
                    <dt>{pickupPlace === 'host' ? d.bookings.pickupAddress : d.places.returnAddress}</dt>
                    <dd className="whitespace-pre-line" data-testid="pickup-address">{atHostAddress}</dd>
                  </div>
                )}
                {booking.deposit_sen > 0 && booking.deposit_status === 'due' && (
                  <div className="row-line"><dt>{d.bookings.deposit}<span className="block text-sm text-muted">{d.bookings.depositDue}</span></dt><dd>{formatRM(booking.deposit_sen)}</dd></div>
                )}
              </dl>
              {/* The host's own instructions are for a pickup at the host; a KLIA terminal has its meeting point. */}
              {pickupPlace === 'host' && <p className="mt-3 leading-relaxed whitespace-pre-line">{instructions || d.bookings.pickupNone}</p>}
              {pickupPlace === 'address' && <p className="mt-3 leading-relaxed">{d.places.addressNote}</p>}
              {kliaMeetings.map((m) => (
                <div key={m.terminal} className="mt-3" data-testid={`klia-meeting-${m.terminal}`}>
                  <h3 className="font-bold">{fmt(d.places.kliaMeeting, { terminal: placeLabel({ place: m.terminal }, locale) })}</h3>
                  <p className="mt-1 leading-relaxed whitespace-pre-line">{m.text || d.bookings.pickupNone}</p>
                </div>
              ))}
            </>
          ) : (
            <>
              {car?.area && (
                <dl className="mt-1">
                  <div className="row-line"><dt>{d.bookings.pickupArea}</dt><dd data-testid="pickup-area">{car.area}</dd></div>
                </dl>
              )}
              <p className="mt-2 leading-relaxed text-muted">{d.bookings.pickupLocked}</p>
            </>
          )}
          {hours && (
            <p className="mt-3 text-sm">
              <strong>{d.bookings.hours}:</strong> <span className="whitespace-pre-line">{hours}</span>
            </p>
          )}
          {(settings.contact_phone || settings.contact_email) && (
            <p className="mt-2 text-sm">
              <strong>{d.bookings.contact}:</strong>{' '}
              {settings.contact_phone && <a className="underline" href={`tel:${settings.contact_phone.replace(/[^+\d]/g, '')}`}>{settings.contact_phone}</a>}
              {settings.contact_phone && settings.contact_email && ' · '}
              {settings.contact_email && <a className="underline" href={`mailto:${settings.contact_email}`}>{settings.contact_email}</a>}
            </p>
          )}
        </section>

        {handoverPhotos.length > 0 && (
          <section className="card" aria-labelledby="handover-photos-title">
            <h2 id="handover-photos-title" className="text-lg font-bold">{d.bookings.handoverPhotos}</h2>
            {handoverPhotos.map((group) => (
              <div key={group.kind} className="mt-2">
                <h3 className="text-sm font-bold">{group.label}</h3>
                <div className="mt-1 flex flex-wrap gap-2">
                  {group.photos.map((photo, index) => (
                    <a key={photo.id} href={`/api/handover-photos/${photo.id}`} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm" data-testid={`renter-${group.kind}-photo`}>
                      {fmt(d.bookings.photoN, { n: index + 1 })} ↗
                    </a>
                  ))}
                </div>
              </div>
            ))}
          </section>
        )}

        {cancelPreview?.ok && (
          <CancelBooking
            bookingId={id}
            rule={describePolicy(cancelPreview.policy, locale)}
            rentalRefund={cancelRentalSen > 0 ? formatRM(cancelRentalSen) : null}
            deliveryRefund={cancelDeliverySen > 0 ? formatRM(cancelDeliverySen) : null}
            serviceFeeRefund={cancelPreview.refunds.serviceFeeSen > 0 ? formatRM(cancelPreview.refunds.serviceFeeSen) : null}
            depositRefund={cancelPreview.refunds.depositSen > 0 ? formatRM(cancelPreview.refunds.depositSen) : null}
            totalRefund={formatRM(cancelPreview.refunds.totalSen)}
            totalSen={cancelPreview.refunds.totalSen}
            serviceFeeKept={cancelPreview.booking.service_fee_sen > 0 && cancelPreview.refunds.serviceFeeSen === 0}
            method={cancelPreview.method}
          />
        )}

        {(open || requests.length > 0) && (
          <section className="card" aria-labelledby="requests-title">
            <h2 id="requests-title" className="text-lg font-bold">{d.bookings.requests}</h2>
            {open && (
              <>
                <p className="mt-1 mb-3 text-sm leading-relaxed text-muted">{d.bookings.requestsNote}</p>
                <RequestForms
                  bookingId={id}
                  min={toKlLocal(new Date())}
                  from={toKlLocal(booking.starts_at)}
                  to={toKlLocal(booking.ends_at)}
                  pendingKinds={requests.filter((r) => r.status === 'pending').map((r) => r.kind)}
                />
              </>
            )}
            {requests.length > 0 && (
              <>
                <h3 className="mt-4 font-bold">{d.bookings.history}</h3>
                <ul className="mt-2 space-y-3">
                  {requests.map((r) => (
                    <li key={r.id} className="rounded-xl border border-line-soft p-3 text-sm" data-testid={`request-${r.status}`}>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <strong>{r.kind === 'cancellation' ? d.request.kindCancellation : d.request.kindDateChange}</strong>
                        <span className={`tag ${r.status === 'approved' ? 'tag-live' : r.status === 'pending' ? 'tag-warn' : ''}`}>{requestStatus[r.status]}</span>
                      </div>
                      <p className="text-muted">{formatDate(r.created_at, locale)}</p>
                      {r.requested_starts_at && r.requested_ends_at && (
                        <p className="mt-1">{formatDateTime(r.requested_starts_at, locale)} – {formatDateTime(r.requested_ends_at, locale)}</p>
                      )}
                      {r.message && <p className="mt-1 whitespace-pre-line">{r.message}</p>}
                      {r.admin_response && (
                        <p className="notice mt-2 whitespace-pre-line">
                          <strong>{d.request.ownerReply}:</strong> {r.admin_response}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        )}
      </main>
    </>
  );
}
