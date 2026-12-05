import 'server-only';
import Stripe from 'stripe';
import { ensureAgreementCurrent } from './agreements';
import { audit } from './audit';
import { enqueueEmail } from './email/outbox';
import { reverseRefundDeduction } from './host/ledger';
import { billplzBaseUrl, createBill, deleteBill, getBill, type BillplzBill } from './billplz';
import { env, type PaymentProvider } from './env';
import type { Locale } from './i18n/config';
import { createServiceClient } from './supabase/server';
import { formatDateTime } from './time';
import type { Booking, RefundPurpose } from './types';

let stripeClient: Stripe | null = null;

/**
 * A renter whose drivers were already approved on an earlier booking can sign at
 * once: the agreement is generated as soon as the payment is confirmed. Best effort;
 * the booking and agreement pages generate it later if this fails.
 */
async function prepareAgreement(bookingId: string): Promise<void> {
  try {
    await ensureAgreementCurrent(bookingId);
  } catch (err) {
    console.error('[payments] agreement not prepared', err instanceof Error ? err.message : 'error');
  }
}

export function getStripe(): Stripe {
  if (!env.stripeSecretKey) throw new Error('PAYMENT_UNAVAILABLE');
  stripeClient ??= new Stripe(env.stripeSecretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  return stripeClient;
}

export type CheckoutOutcome = 'paid' | 'processing' | 'open' | 'expired' | 'needs_attention' | 'not_found';

/** How long a Stripe Checkout session may last: 30 minutes to 24 hours from its creation (a few seconds of slack each way). */
export const STRIPE_MIN_SESSION_SECONDS = 30 * 60 + 10;
export const STRIPE_MAX_SESSION_SECONDS = 24 * 3600 - 60;

/**
 * A payment session that can no longer be paid (expired, a bill deleted, or a delayed payment that failed) releases the
 * booking's hold. An accepted request is the exception: its session may end before its payment window does (it ends a
 * few minutes before, a Stripe session lasts 24 hours at most, and a delayed payment can fail), and the renter may start
 * another. Its dates stay held until the window closes, when the hold expiry releases them; the ended session is marked
 * (expired or failed) so it is not offered again, and after a failed payment the booking is unpaid again, so "Pay now"
 * can start a new checkout. Returns whether the hold was released. A booking that cannot be read is never released.
 */
async function releaseAfterClosedCheckout(bookingId: string, checkoutSessionId: string, paymentStatus: 'expired' | 'failed' = 'expired'): Promise<boolean> {
  const db = createServiceClient();
  const { data: booking, error } = await db.from('bookings').select('approval_status').eq('id', bookingId).maybeSingle();
  if (error) throw new Error('booking not read');
  if (booking?.approval_status !== 'accepted') {
    const { data } = await db.rpc('release_booking_hold', { p_booking_id: bookingId, p_payment_status: paymentStatus });
    return data === true;
  }
  const { data: released, error: releaseError } = await db.rpc('release_hold_if_due', { p_booking_id: bookingId, p_payment_status: paymentStatus });
  if (releaseError) throw new Error('release_hold_if_due failed');
  if (released === true) return true;
  await db.from('payments').update({ status: paymentStatus }).eq('checkout_session_id', checkoutSessionId).in('status', ['open', 'processing']);
  if (paymentStatus === 'failed') {
    await db
      .from('bookings')
      .update({ payment_status: 'unpaid', updated_at: new Date().toISOString() })
      .eq('id', bookingId)
      .eq('status', 'pending_payment')
      .eq('payment_status', 'processing');
  }
  return false;
}

/** Whether a sync that finds a checkout ended also releases the hold (the hold expiry releases it itself, once every checkout is closed). */
type SyncOptions = { release?: boolean };

/**
 * Creates the hosted Stripe Checkout session for a booking that already
 * holds a unit. The session expires before the hold does.
 */
export async function createCheckoutSession(input: {
  booking: Pick<
    Booking,
    | 'id'
    | 'reference'
    | 'customer_email'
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
  modelName: string;
  locale: Locale;
  holdMinutes: number;
  /**
   * When the session must end, if not `holdMinutes` from now: an accepted request's ends before its payment window
   * closes. Stripe accepts 30 minutes to 24 hours from now; anything else is refused before Stripe is called.
   */
  expiresAt?: Date;
  /** Stripe's idempotency key; one per booking unless the booking may need a new session later (a request's). */
  idempotencyKey?: string;
}): Promise<string> {
  const { booking, modelName, locale, holdMinutes } = input;
  const stripe = getStripe();
  const period = `${formatDateTime(booking.starts_at, locale)} – ${formatDateTime(booking.ends_at, locale)}`;
  // What the renter pays, line by line. A line of 0 is left out (Stripe does not accept it), and the
  // lines add up to booking.total_sen, which is also what the payment is confirmed against. The delivery
  // and collection fees (KLIA or the renter's address, both directions) are one line.
  const en = locale === 'en';
  const lines = [
    { amountSen: booking.rental_total_sen, name: en ? `${modelName} rental · ${booking.days} day(s)` : `Sewa ${modelName} · ${booking.days} hari`, description: period },
    { amountSen: booking.service_fee_sen, name: en ? 'Service fee' : 'Caj perkhidmatan', description: undefined },
    { amountSen: (booking.pickup_fee_sen ?? 0) + (booking.return_fee_sen ?? 0), name: en ? 'Delivery and collection' : 'Penghantaran dan pengambilan', description: undefined },
    {
      amountSen: booking.deposit_online ? booking.deposit_sen : 0,
      name: en ? 'Refundable deposit' : 'Deposit boleh dipulangkan',
      description: en ? 'Returned after the car is returned' : 'Dipulangkan selepas kereta dipulangkan',
    },
  ].filter((line) => line.amountSen > 0);
  // The renter must be charged exactly what the payment is confirmed against: a mismatch would take the money and
  // then leave the booking needing attention, so nothing is charged.
  if (lines.reduce((sum, line) => sum + line.amountSen, 0) !== booking.total_sen) {
    console.error('[payments] checkout lines do not add up to the booking total', booking.id);
    throw new Error('PAYMENT_UNAVAILABLE');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  // Stripe requires at least 30 minutes; a few seconds of slack keeps us above it.
  const expiresAt = input.expiresAt ? Math.floor(input.expiresAt.getTime() / 1000) : nowSeconds + Math.max(30, holdMinutes) * 60 + 20;
  if (expiresAt < nowSeconds + STRIPE_MIN_SESSION_SECONDS || expiresAt > nowSeconds + STRIPE_MAX_SESSION_SECONDS) throw new Error('PAYMENT_UNAVAILABLE');
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      // Payment methods are chosen by Stripe from what the account has enabled (cards, FPX).
      currency: 'myr',
      line_items: lines.map((line) => ({
        quantity: 1,
        price_data: {
          currency: 'myr',
          unit_amount: line.amountSen,
          product_data: { name: line.name, ...(line.description ? { description: line.description } : {}) },
        },
      })),
      customer_email: booking.customer_email,
      client_reference_id: booking.id,
      metadata: { booking_id: booking.id, reference: booking.reference },
      payment_intent_data: {
        description: `${booking.reference} · ${modelName}`,
        metadata: { booking_id: booking.id, reference: booking.reference },
      },
      locale: locale === 'en' ? 'en' : 'ms',
      expires_at: expiresAt,
      success_url: `${env.appUrl}/book/status?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.appUrl}/book/status?b=${booking.id}`,
    },
    { idempotencyKey: input.idempotencyKey ?? `checkout-${booking.id}` },
  );
  if (!session.url) throw new Error('PAYMENT_UNAVAILABLE');

  const { error } = await createServiceClient().from('payments').insert({
    booking_id: booking.id,
    provider: 'stripe',
    checkout_session_id: session.id,
    amount_sen: booking.total_sen,
    status: 'open',
    livemode: session.livemode,
  });
  if (error) throw new Error('PAYMENT_UNAVAILABLE');
  return session.url;
}

type CheckoutInput = Parameters<typeof createCheckoutSession>[0] & { customerName: string };

/** Creates a Billplz bill for a booking that already holds a unit. */
async function createBillplzCheckout(input: CheckoutInput): Promise<string> {
  const { booking, modelName, locale } = input;
  const period = `${formatDateTime(booking.starts_at, locale)} - ${formatDateTime(booking.ends_at, locale)}`;
  const what = locale === 'en' ? `${modelName} rental, ${booking.days} day(s)` : `Sewa ${modelName}, ${booking.days} hari`;
  const bill = await createBill({
    email: booking.customer_email,
    name: input.customerName,
    amountSen: booking.total_sen,
    description: `${booking.reference} · ${what} · ${period}`,
    reference: booking.reference,
    callbackUrl: `${env.appUrl}/api/billplz/callback`,
    // Billplz appends billplz[id], billplz[paid]... and a signature to this address.
    redirectUrl: `${env.appUrl}/book/status?b=${booking.id}`,
  });
  const { error } = await createServiceClient().from('payments').insert({
    booking_id: booking.id,
    provider: 'billplz',
    checkout_session_id: bill.id,
    amount_sen: booking.total_sen,
    status: 'open',
    livemode: !env.billplzSandbox,
  });
  if (error) {
    await deleteBill(bill.id).catch(() => undefined);
    throw new Error('PAYMENT_UNAVAILABLE');
  }
  return bill.url;
}

/** Starts hosted checkout with the given provider and returns the address to send the customer to. */
export async function createCheckout(provider: PaymentProvider, input: CheckoutInput): Promise<string> {
  return provider === 'billplz' ? createBillplzCheckout(input) : createCheckoutSession(input);
}

export type PaymentRef = { provider: string; checkout_session_id: string };

/** Applies the state of a Billplz bill (from a verified callback or fetched with our API key). */
export async function applyBillplzBill(bill: BillplzBill, options: SyncOptions = {}): Promise<CheckoutOutcome> {
  const db = createServiceClient();
  const { data: payment } = await db.from('payments').select('booking_id').eq('provider', 'billplz').eq('checkout_session_id', bill.id).maybeSingle();
  if (!payment) return 'not_found';
  if (bill.paid && bill.state === 'paid') {
    const { data, error } = await db.rpc('record_payment_success', {
      p_booking_id: payment.booking_id,
      p_checkout_session_id: bill.id,
      p_payment_intent_id: bill.id,
      p_amount_sen: bill.paid_amount || bill.amount,
      p_method: 'billplz',
      p_receipt_url: bill.url || `${billplzBaseUrl()}/bills/${bill.id}`,
      p_livemode: !env.billplzSandbox,
    });
    if (error) throw new Error('record_payment_success failed');
    if (data === 'needs_attention') return 'needs_attention';
    if (data === 'paid') await prepareAgreement(payment.booking_id);
    return data === 'not_found' ? 'not_found' : 'paid';
  }
  if (bill.state === 'deleted') {
    if (options.release !== false) await releaseAfterClosedCheckout(payment.booking_id, bill.id);
    return 'expired';
  }
  return 'open';
}

/** Authenticated reconciliation for either provider: reads the live state and applies it. */
export async function syncPayment(ref: PaymentRef, options: SyncOptions = {}): Promise<CheckoutOutcome> {
  if (ref.provider === 'billplz') {
    const bill = await getBill(ref.checkout_session_id);
    return bill ? applyBillplzBill(bill, options) : 'not_found';
  }
  return syncCheckoutSession(ref.checkout_session_id, options);
}

/** Closes an unpaid checkout so it can no longer be paid. Errors are left to the re-check that follows. */
export async function closeCheckout(ref: PaymentRef): Promise<void> {
  try {
    if (ref.provider === 'billplz') await deleteBill(ref.checkout_session_id);
    else await getStripe().checkout.sessions.expire(ref.checkout_session_id);
  } catch {
    // It may have completed or expired in the meantime; the re-check decides.
  }
}

/** Address to resume an unfinished checkout, or null when it can no longer be paid. */
export async function resumeUrl(ref: PaymentRef): Promise<string | null> {
  try {
    if (ref.provider === 'billplz') {
      const bill = await getBill(ref.checkout_session_id);
      return bill && bill.state === 'due' ? bill.url : null;
    }
    const session = await getStripe().checkout.sessions.retrieve(ref.checkout_session_id);
    return session.status === 'open' ? session.url : null;
  } catch {
    return null;
  }
}

/**
 * Authenticated reconciliation: asks Stripe (with our secret key) for the
 * current state of a session and applies it. This, and verified webhook
 * events that call it, are the only ways a booking becomes paid. Reading the
 * live state each time also makes duplicate and out-of-order events harmless.
 */
export async function syncCheckoutSession(sessionId: string, options: SyncOptions = {}): Promise<CheckoutOutcome> {
  const db = createServiceClient();
  const session = await getStripe().checkout.sessions.retrieve(sessionId, { expand: ['payment_intent.latest_charge'] });
  const bookingId = session.client_reference_id ?? session.metadata?.booking_id;
  if (!bookingId) return 'not_found';

  if (session.status === 'complete' && session.payment_status === 'paid') {
    const intent = typeof session.payment_intent === 'object' ? session.payment_intent : null;
    const charge = intent && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
    const { data, error } = await db.rpc('record_payment_success', {
      p_booking_id: bookingId,
      p_checkout_session_id: session.id,
      p_payment_intent_id: intent?.id ?? (typeof session.payment_intent === 'string' ? session.payment_intent : null),
      p_amount_sen: session.amount_total ?? 0,
      p_method: charge?.payment_method_details?.type ?? null,
      p_receipt_url: charge?.receipt_url ?? null,
      p_livemode: session.livemode,
    });
    if (error) throw new Error('record_payment_success failed');
    if (data === 'needs_attention') return 'needs_attention';
    if (data === 'paid') await prepareAgreement(bookingId);
    return data === 'not_found' ? 'not_found' : 'paid';
  }

  if (session.status === 'complete') {
    // A delayed payment that failed leaves its session complete and unpaid: the checkout has ended, it is not processing.
    const { data: row } = await db.from('payments').select('status').eq('checkout_session_id', session.id).maybeSingle();
    if (row?.status === 'failed') return 'expired';
    // Paid with a delayed method: the bank has not confirmed yet. Keep the hold.
    await db.from('payments').update({ status: 'processing' }).eq('checkout_session_id', session.id).eq('status', 'open');
    await db.from('bookings').update({ payment_status: 'processing' }).eq('id', bookingId).eq('status', 'pending_payment').eq('payment_status', 'unpaid');
    return 'processing';
  }

  if (session.status === 'expired') {
    if (options.release !== false) await releaseAfterClosedCheckout(bookingId, session.id);
    return 'expired';
  }
  return 'open';
}

/**
 * Releases holds whose time is up, but only after every payment session of the booking has been closed and checked.
 * Runs from the scheduler and before each new hold, so it keeps working across restarts and deployments.
 *
 * Every checkout that may still be paid (open, processing, or paid but not applied) is checked; every one still open is
 * closed at its provider and checked again. The hold is released only when all of them have ended: one that is paid
 * confirms the booking, one that is processing keeps the hold until the bank answers (a delayed payment), and one that
 * could not be closed keeps the hold until a later run. A booking whose checkouts all ended earlier has its latest one
 * checked, as before.
 */
export async function reconcileExpiredHolds(): Promise<{ checked: number; released: number; paid: number; processing: number }> {
  const db = createServiceClient();
  const result = { checked: 0, released: 0, paid: 0, processing: 0 };
  const { data: holds } = await db
    .from('occupancy')
    .select('booking_id')
    .eq('kind', 'hold')
    .lt('expires_at', new Date().toISOString())
    .limit(50);

  for (const hold of holds ?? []) {
    if (!hold.booking_id) continue;
    result.checked += 1;
    try {
      const { data: rows, error } = await db
        .from('payments')
        .select('provider, checkout_session_id, status')
        .eq('booking_id', hold.booking_id)
        .not('checkout_session_id', 'is', null)
        .order('created_at', { ascending: false });
      if (error) throw new Error('payments not read');
      const checkouts = ((rows ?? []) as (PaymentRef & { status: string })[]).filter((row) => !!row.checkout_session_id);

      if (checkouts.length === 0) {
        // Checkout was never created (for example the visitor left first, or a request was never answered).
        // Released only if the hold is still due under the booking's lock: a host who accepted the request
        // since it was listed above has extended the hold, and that stands.
        const { data: released, error: releaseError } = await db.rpc('release_hold_if_due', { p_booking_id: hold.booking_id, p_payment_status: 'expired' });
        if (releaseError) throw new Error('release_hold_if_due failed');
        if (released === true) result.released += 1;
        continue;
      }

      const live = checkouts.filter((row) => ['open', 'processing', 'succeeded'].includes(row.status));
      const refs: PaymentRef[] = (live.length > 0 ? live : checkouts.slice(0, 1)).map((row) => ({ provider: row.provider, checkout_session_id: row.checkout_session_id }));
      const outcomes: CheckoutOutcome[] = [];
      for (const ref of refs) outcomes.push(await syncPayment(ref, { release: false }));
      // Close every checkout still open first so none can be paid, then check each once more.
      for (const [i, ref] of refs.entries()) {
        if (outcomes[i] !== 'open') continue;
        await closeCheckout(ref);
        outcomes[i] = await syncPayment(ref, { release: false });
      }

      if (outcomes.includes('paid')) result.paid += 1;
      else if (outcomes.includes('processing')) result.processing += 1;
      else if (outcomes.includes('open')) console.error('[reconcile] a checkout could not be closed; the hold is kept', hold.booking_id);
      else if (outcomes.every((outcome) => outcome === 'expired')) {
        if (await releaseAfterClosedCheckout(hold.booking_id, refs[0].checkout_session_id)) result.released += 1;
      }
    } catch (err) {
      console.error('[reconcile] hold check failed', hold.booking_id, err instanceof Error ? err.message : 'error');
    }
  }
  return result;
}

/** Applies one verified Stripe event. Replays are detected and skipped. */
export async function handleStripeEvent(event: Stripe.Event): Promise<string> {
  const db = createServiceClient();
  const { data: seen } = await db.from('payment_events').select('outcome').eq('provider_event_id', event.id).maybeSingle();
  if (seen?.outcome) return 'duplicate';

  let outcome = 'ignored';
  let bookingId: string | null = null;

  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.expired': {
      const session = event.data.object;
      bookingId = session.client_reference_id ?? session.metadata?.booking_id ?? null;
      outcome = await syncCheckoutSession(session.id);
      break;
    }
    case 'checkout.session.async_payment_failed': {
      const session = event.data.object;
      bookingId = session.client_reference_id ?? session.metadata?.booking_id ?? null;
      if (bookingId) {
        // As any ended checkout: an accepted request keeps its dates until its payment window closes, and may be paid again.
        await releaseAfterClosedCheckout(bookingId, session.id, 'failed');
        outcome = 'failed';
      }
      break;
    }
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed': {
      bookingId = await applyStripeRefund(event.data.object);
      outcome = 'refund_synced';
      break;
    }
    case 'charge.refunded': {
      const charge = event.data.object;
      const refunds = await getStripe().refunds.list({ charge: charge.id, limit: 20 });
      for (const refund of refunds.data) bookingId = (await applyStripeRefund(refund)) ?? bookingId;
      outcome = 'refund_synced';
      break;
    }
  }

  // Recorded only after the work succeeded, so a failed attempt is retried by Stripe.
  await db
    .from('payment_events')
    .upsert({ provider_event_id: event.id, type: event.type, booking_id: bookingId, outcome }, { onConflict: 'provider_event_id' });
  return outcome;
}

export function mapRefundStatus(status: string | null): 'pending' | 'succeeded' | 'failed' {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'failed' || status === 'canceled') return 'failed';
  return 'pending';
}

/** Mirrors a Stripe refund into our ledger. Returns the booking id it belongs to. */
async function applyStripeRefund(refund: Stripe.Refund): Promise<string | null> {
  const db = createServiceClient();
  const status = mapRefundStatus(refund.status);
  const rowId = refund.metadata?.refund_row_id;

  let { data: row } = rowId
    ? await db.from('refunds').select('*').eq('id', rowId).maybeSingle()
    : await db.from('refunds').select('*').eq('provider_refund_id', refund.id).maybeSingle();

  if (!row) {
    // A refund made directly in the Stripe dashboard: record it so the ledger stays true.
    const intentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
    if (!intentId) return null;
    const { data: payment } = await db.from('payments').select('id, booking_id').eq('payment_intent_id', intentId).maybeSingle();
    if (!payment) return null;
    const inserted = await db
      .from('refunds')
      .upsert(
        {
          booking_id: payment.booking_id,
          payment_id: payment.id,
          amount_sen: refund.amount,
          reason: 'Refunded in the Stripe dashboard',
          status,
          idempotency_key: `stripe:${refund.id}`,
          provider_refund_id: refund.id,
        },
        { onConflict: 'idempotency_key' },
      )
      .select('*')
      .single();
    row = inserted.data;
    if (!row) return payment.booking_id;
    await audit({ action: 'refund.recorded_from_provider', bookingId: payment.booking_id, entityType: 'refund', entityId: row.id, metadata: { amount_sen: refund.amount } });
  } else if (row.status !== status || !row.provider_refund_id) {
    await db
      .from('refunds')
      .update({ status, provider_refund_id: refund.id, failure_reason: refund.failure_reason ?? null, updated_at: new Date().toISOString() })
      .eq('id', row.id);
  }

  await db.rpc('sync_refund_totals', { p_booking_id: row.booking_id });
  if (status === 'failed') {
    // A rental refund that took something off the host's earning gives it back (once). The failed status stands; a
    // reversal that cannot be written throws, so Stripe delivers the event again and it is retried (and audited).
    const reversal = await reverseRefundDeduction({ refundId: row.id, actor: null });
    if (reversal.status === 'failed') throw new Error('refund deduction not given back');
  }
  if (status === 'succeeded') {
    // A deposit refund also goes into the deposit ledger as returned (once; skipped for other purposes).
    // A failure throws, so the event is not recorded as handled and Stripe delivers it again.
    const { error: depositError } = await db.rpc('record_deposit_refund', { p_refund_id: row.id, p_actor: null });
    if (depositError) throw new Error('record_deposit_refund failed');
    await notifyRefund(row.booking_id, row.id, row.amount_sen, row.reason, { purpose: row.purpose });
  }
  return row.booking_id;
}

/**
 * Tells the renter a refund reached them, naming what it returned. A refund paid by bank transfer carries
 * the transfer's reference (never the renter's account number). Queued once per refund.
 */
export async function notifyRefund(
  bookingId: string,
  refundId: string,
  amountSen: number,
  reason: string,
  returned: { purpose: RefundPurpose; transferReference?: string | null },
): Promise<void> {
  const { data: booking } = await createServiceClient().from('bookings').select('customer_email, locale').eq('id', bookingId).maybeSingle();
  if (!booking) return;
  await enqueueEmail({
    dedupeKey: `refund_issued:${refundId}`,
    to: booking.customer_email,
    locale: booking.locale,
    template: 'refund_issued',
    bookingId,
    data: { amount_sen: amountSen, reason, purpose: returned.purpose, ...(returned.transferReference ? { transfer_reference: returned.transferReference } : {}) },
  });
}
