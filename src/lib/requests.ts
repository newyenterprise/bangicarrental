import 'server-only';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { GENERIC_ERROR, INVALID_INPUT, dbError, type FormState, type Msg } from './admin/form';
import { audit } from './audit';
import type { SessionUser } from './auth';
import { bookTrip, readBookingForm, type CheckoutState } from './booking-form';
import type { PaymentProvider } from './env';
import { chooseProviders } from './payment-methods';
import {
  STRIPE_MAX_SESSION_SECONDS,
  STRIPE_MIN_SESSION_SECONDS,
  closeCheckout,
  createCheckout,
  reconcileExpiredHolds,
  resumeUrl,
  syncPayment,
  type PaymentRef,
} from './payments';
import { getLaunchStatus, getSettings, localized } from './settings';
import { createServiceClient } from './supabase/server';
import type { Booking } from './types';

/**
 * Request-first booking. A renter sends a request (the dates are held, nothing is paid), the host of the car or an
 * admin accepts or declines it, and after an accept the renter pays within the payment window. The database decides
 * every rule (book_vehicle in request mode, respond_to_request, lapse_requests) and writes the audit entries; this file
 * checks who is asking, starts the payment and words the answers.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The request counterpart of startCheckout: the same form and checks (signed in, contact details, the terms agreed,
 * at most two unpaid bookings or requests per email, the places resolved again and the total the renter was shown),
 * with no payment. On success the renter is sent to the booking's page, which shows the request waiting for the host.
 */
export async function sendRequest(form: FormData): Promise<CheckoutState> {
  const read = await readBookingForm(form);
  if (!read.ok) return read.state;
  const { user, values, name, phone, locale } = read.input;

  const launch = await getLaunchStatus();
  // The renter pays once the host accepts: a request is only worth sending while payments work.
  if (launch.paymentMode === 'unconfigured') return { error: 'PAYMENT_UNAVAILABLE', values };
  if (!launch.bookingsOpen) return { error: 'BOOKINGS_CLOSED', values };

  // Free any cars whose hold has run out before trying to take one.
  try {
    await reconcileExpiredHolds();
  } catch {
    // Not fatal: a stale hold only makes the car look busy for longer.
  }

  const db = createServiceClient();
  const settings = await getSettings();
  const requested = await bookTrip(read.input, 'request', localized(settings, 'cancellation_terms', locale));
  if (!requested.ok) return requested.state;
  // Remember the latest name and phone for next time.
  await db.from('profiles').update({ full_name: name, phone }).eq('id', user.id);

  // The database recorded the request in the audit log and queued the host's email.
  redirect(`/bookings/${requested.booked.booking_id}?requested=1`);
}

const ANSWERED: Record<'accepted' | 'declined', Msg> = {
  accepted: [
    'Permintaan diterima. Penyewa diberitahu dan perlu membayar sebelum tempoh bayaran tamat.',
    'Request accepted. The renter is told and must pay before the payment window closes.',
  ],
  declined: ['Permintaan ditolak dan tarikhnya dilepaskan. Penyewa diberitahu.', 'Request declined and its dates released. The renter is told.'],
};

/**
 * Accepts or declines a request. The caller has checked who `actor` is (the host of the car, through the host_bookings
 * view, or an admin); respond_to_request checks it again and refuses anyone else with NOT_ALLOWED. An answer that comes
 * too late (already answered, lapsed, no longer held, or no time left to pay) changes nothing.
 */
export async function answerRequest(bookingId: string, accept: boolean, actor: SessionUser): Promise<FormState> {
  if (!UUID.test(bookingId)) return { error: INVALID_INPUT };
  const { data, error } = await createServiceClient().rpc('respond_to_request', { p_booking_id: bookingId, p_accept: accept, p_actor: actor.id });
  if (error) return { error: dbError(error) };
  const answer: unknown = data;
  if (answer === 'too_late') return { error: dbError({ message: 'REQUEST_CLOSED' }) };
  if (answer !== 'accepted' && answer !== 'declined') return { error: GENERIC_ERROR };

  revalidatePath(`/host/bookings/${bookingId}`);
  revalidatePath('/host/bookings');
  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath('/admin');
  revalidatePath(`/bookings/${bookingId}`);
  return { ok: ANSWERED[answer] };
}

/** Marks every request the host did not answer in time as lapsed and frees its dates. Run every scheduler tick. */
export async function lapseRequests(): Promise<number> {
  const { data, error } = await createServiceClient().rpc('lapse_requests');
  if (error) throw new Error(`requests not lapsed: ${error.code ?? error.message}`);
  return typeof data === 'number' ? data : 0;
}

/** Why an accepted request cannot be paid now. */
export type PayRefusal = 'NOT_FOUND' | 'NOT_PAYABLE' | 'PAY_WINDOW_CLOSED' | 'PAYMENT_UNAVAILABLE' | 'PAYMENT_STARTED' | 'METHOD_UNAVAILABLE' | 'CHECKOUT_OPEN';

export class PayRefused extends Error {
  /** `method` is set with METHOD_UNAVAILABLE (the method the renter chose, which could not be started) and with CHECKOUT_OPEN (the method of the checkout that is still open). */
  constructor(
    readonly code: PayRefusal,
    readonly method?: PaymentProvider,
  ) {
    super(code);
  }
}

/** The payment session ends this long before the payment window, as an instant hold outlives its session. */
export const SESSION_MARGIN_MS = 3 * 60_000;
/** No payment is started with less than this left before the window closes. */
export const MIN_TIME_TO_PAY_MS = 5 * 60_000;

type PayableBooking = Pick<
  Booking,
  | 'id'
  | 'reference'
  | 'renter_id'
  | 'customer_email'
  | 'customer_name'
  | 'locale'
  | 'status'
  | 'approval_status'
  | 'payment_status'
  | 'pay_by'
  | 'model_id'
  | 'rental_total_sen'
  | 'service_fee_sen'
  | 'deposit_sen'
  | 'deposit_online'
  | 'pickup_fee_sen'
  | 'return_fee_sen'
  | 'total_sen'
  | 'days'
  | 'starts_at'
  | 'ends_at'
>;
const PAYABLE_COLUMNS =
  'id, reference, renter_id, customer_email, customer_name, locale, status, approval_status, payment_status, pay_by, model_id, rental_total_sen, service_fee_sen, deposit_sen, deposit_online, pickup_fee_sen, return_fee_sen, total_sen, days, starts_at, ends_at';

/**
 * The renter's own accepted request, still held and not paid in any way (a payment processing or flagged is a payment
 * started: the status page shows where it stands), with enough of its payment window left to start a payment.
 */
async function payableBooking(bookingId: string, user: SessionUser): Promise<PayableBooking & { pay_by: string }> {
  if (!UUID.test(bookingId)) throw new PayRefused('NOT_FOUND');
  const { data, error } = await createServiceClient().from('bookings').select(PAYABLE_COLUMNS).eq('id', bookingId).maybeSingle();
  if (error) throw new PayRefused('PAYMENT_UNAVAILABLE');
  const booking = data as PayableBooking | null;
  if (!booking || booking.renter_id !== user.id) throw new PayRefused('NOT_FOUND');
  if (booking.status !== 'pending_payment' || booking.approval_status !== 'accepted' || !booking.pay_by) throw new PayRefused('NOT_PAYABLE');
  if (booking.payment_status !== 'unpaid') throw new PayRefused('PAYMENT_STARTED');
  if (new Date(booking.pay_by).getTime() - Date.now() < MIN_TIME_TO_PAY_MS) throw new PayRefused('PAY_WINDOW_CLOSED');
  return booking as PayableBooking & { pay_by: string };
}

/** Checkouts of the booking that may still be paid or are being paid (a delayed payment processing), oldest first. */
async function liveCheckouts(bookingId: string): Promise<(PaymentRef & { status: string })[]> {
  const { data, error } = await createServiceClient()
    .from('payments')
    .select('provider, checkout_session_id, status')
    .eq('booking_id', bookingId)
    .in('status', ['open', 'processing'])
    .not('checkout_session_id', 'is', null)
    .order('created_at', { ascending: true });
  if (error) throw new PayRefused('PAYMENT_UNAVAILABLE');
  return ((data ?? []) as (PaymentRef & { status: string })[]).filter((p) => !!p.checkout_session_id);
}

/**
 * The checkout for an accepted request, for its renter: the address to pay at. Refused (PayRefused) unless the
 * booking is the renter's, accepted and still held, with at least MIN_TIME_TO_PAY_MS of its window left.
 *
 * A checkout already open for the booking is reused while it can be paid; one that cannot (paid meanwhile, or the
 * provider cannot be reached) is never replaced by a second one. The payment session never outlives the window: a
 * Stripe session ends SESSION_MARGIN_MS before pay_by (a Stripe session must last at least 30 minutes, so Stripe is
 * skipped with less time than that left); a Billplz bill has no end of its own and is closed by the hold expiry at
 * pay_by, as an instant hold's bill is (see reconcileExpiredHolds).
 *
 * `method` is the provider the renter picked when both are on offer: only that one is tried, and if it cannot create the
 * payment the renter is told (METHOD_UNAVAILABLE) rather than sent to the other. With no valid choice the primary is
 * tried and then the backup.
 */
export async function payForAcceptedRequest(bookingId: string, user: SessionUser, method: PaymentProvider | null = null): Promise<string> {
  let booking = await payableBooking(bookingId, user);

  const live = await liveCheckouts(booking.id);
  // A delayed payment waiting for the bank is a payment started: never a second checkout beside it.
  if (live.some((checkout) => checkout.status === 'processing')) throw new PayRefused('PAYMENT_STARTED');
  const [existing] = live;
  const launch = await getLaunchStatus();
  if (existing) {
    // The renter picked the other method than the checkout already open: the pick is honoured, never the old checkout.
    const switching = !!method && method !== existing.provider && launch.methods.includes(method);
    if (!switching) {
      const url = await resumeUrl(existing);
      if (url) return url;
    }
    let outcome: Awaited<ReturnType<typeof syncPayment>>;
    try {
      outcome = await syncPayment(existing);
    } catch {
      throw new PayRefused('PAYMENT_UNAVAILABLE');
    }
    if (switching && outcome === 'open') {
      // Not paid meanwhile: close it, and go on only once the provider confirms it can no longer be paid. Never two
      // checkouts that can be paid for one booking, and never the old one handed back after the renter picked the other.
      await closeCheckout(existing);
      try {
        outcome = await syncPayment(existing);
      } catch {
        outcome = 'open';
      }
      if (outcome === 'open') throw new PayRefused('CHECKOUT_OPEN', existing.provider as PaymentProvider);
    }
    // Paid, processing or flagged: the status page tells the renter where it stands.
    if (outcome !== 'expired') throw new PayRefused(outcome === 'open' ? 'PAYMENT_UNAVAILABLE' : 'PAYMENT_STARTED');
    // The session ended before the window did (a Stripe session lasts 24 hours at most): a new one may be started.
    booking = await payableBooking(bookingId, user);
  }

  if (launch.paymentMode === 'unconfigured') throw new PayRefused('PAYMENT_UNAVAILABLE');

  const db = createServiceClient();
  const [{ data: model }, { count }] = await Promise.all([
    db.from('vehicle_models').select('name').eq('id', booking.model_id).maybeSingle(),
    db.from('payments').select('id', { count: 'exact', head: true }).eq('booking_id', booking.id),
  ]);
  const sessionEnd = new Date(new Date(booking.pay_by).getTime() - SESSION_MARGIN_MS);
  const input = {
    booking,
    customerName: booking.customer_name,
    modelName: (model?.name as string | undefined) ?? '',
    locale: booking.locale,
    holdMinutes: 0,
    // One Stripe key per attempt, so a session that ended can be followed by another.
    idempotencyKey: `request-checkout-${booking.id}-${count ?? 0}`,
  };

  let checkoutUrl: string | null = null;
  let usedProvider: PaymentProvider | null = null;
  let tooLittleTime = false;
  const providers = chooseProviders(launch.methods, method);
  for (const provider of providers) {
    if (checkoutUrl) continue;
    let expiresAt: Date | undefined;
    if (provider === 'stripe') {
      const now = Date.now();
      if (sessionEnd.getTime() < now + STRIPE_MIN_SESSION_SECONDS * 1000) {
        tooLittleTime = true;
        continue;
      }
      expiresAt = new Date(Math.min(sessionEnd.getTime(), now + STRIPE_MAX_SESSION_SECONDS * 1000));
    }
    try {
      checkoutUrl = await createCheckout(provider, { ...input, expiresAt });
      usedProvider = provider;
    } catch (err) {
      console.error(`[request] ${provider} could not create the payment`, err instanceof Error ? err.message.slice(0, 80) : 'error');
    }
  }
  if (!checkoutUrl || !usedProvider) {
    // With another method to pick, say which one cannot be used (a card session that would outlive the window too).
    if (providers.length === 1 && launch.methods.length > 1) throw new PayRefused('METHOD_UNAVAILABLE', providers[0]);
    throw new PayRefused(tooLittleTime ? 'PAY_WINDOW_CLOSED' : 'PAYMENT_UNAVAILABLE');
  }

  // Two "Pay now" at the same moment (two tabs) could each have started one: the first stays, any other is closed.
  const open = (await liveCheckouts(booking.id)).filter((checkout) => checkout.status === 'open');
  if (open.length > 1) {
    for (const extra of open.slice(1)) {
      await closeCheckout(extra);
      await db.from('payments').update({ status: 'expired' }).eq('checkout_session_id', extra.checkout_session_id).eq('status', 'open');
    }
    const first = await resumeUrl(open[0]);
    if (!first) throw new PayRefused('PAYMENT_UNAVAILABLE');
    checkoutUrl = first;
  }

  await audit({
    actor: user,
    action: 'request.checkout_created',
    bookingId: booking.id,
    entityType: 'booking',
    entityId: booking.id,
    metadata: { provider: usedProvider, total_sen: booking.total_sen, pay_by: booking.pay_by },
  });
  return checkoutUrl;
}
