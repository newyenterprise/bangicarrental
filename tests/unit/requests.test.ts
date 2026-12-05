import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeHandler } from './fake-supabase';

const state = vi.hoisted(() => ({
  client: null as unknown,
  user: null as null | { id: string; email: string; role: 'renter' | 'admin' },
  launch: { paymentMode: 'test', bookingsOpen: true, provider: 'billplz', backup: null, methods: ['billplz'] } as { paymentMode: string; bookingsOpen: boolean; provider: string; backup: string | null; methods: string[] },
  stripeArgs: null as null | Record<string, unknown>,
  stripeOptions: null as null | Record<string, unknown>,
  stripeFails: false,
  bills: [] as string[],
  billState: {} as Record<string, { state: 'due' | 'paid' | 'deleted'; paid: boolean } | 'unreachable'>,
}));
const audit = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
const deleteBill = vi.hoisted(() => vi.fn(async (id: string) => id.length > 0));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => state.user }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock('@/lib/settings', () => ({
  getLaunchStatus: async () => state.launch,
  getSettings: async () => ({}),
  localized: () => 'The terms',
}));
vi.mock('@/lib/billplz', () => ({
  billplzBaseUrl: () => 'https://billplz.test',
  createBill: async () => {
    const id = `bill_${state.bills.length + 1}`;
    state.bills.push(id);
    return { id, url: `https://billplz.test/bills/${id}` };
  },
  getBill: async (id: string) => {
    const bill = state.billState[id];
    if (bill === 'unreachable') throw new Error('Billplz could not return the bill (503)');
    return { id, collection_id: 'c', amount: 123500, paid_amount: bill?.paid ? 123500 : 0, url: `https://billplz.test/bills/${id}`, state: bill?.state ?? 'due', paid: bill?.paid ?? false };
  },
  deleteBill,
}));
vi.mock('stripe', () => {
  class Stripe {
    checkout = {
      sessions: {
        create: async (args: Record<string, unknown>, options: Record<string, unknown>) => {
          if (state.stripeFails) throw new Error('stripe is down');
          state.stripeArgs = args;
          state.stripeOptions = options;
          return { id: 'cs_test_1', url: 'https://checkout.stripe.test/cs_test_1', livemode: false };
        },
      },
    };
    static errors = { StripeError: class extends Error {} };
  }
  return { default: Stripe };
});

process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
const { PayRefused, answerRequest, lapseRequests, payForAcceptedRequest, sendRequest } = await import('@/lib/requests');

const RENTER = { id: '11111111-1111-4111-8111-111111111111', email: 'aina@example.test', role: 'renter' as const };
const BOOKING_ID = '22222222-2222-4222-8222-222222222222';
const CAR_ID = '33333333-3333-4333-8333-333333333333';
const hours = (n: number) => new Date(Date.now() + n * 3600_000).toISOString();

function withClient(handler: FakeHandler) {
  const fake = fakeSupabase(handler);
  state.client = fake.client;
  return fake;
}
const rpc = (calls: FakeCall[], name: string) => calls.filter((c) => c.op === 'rpc' && c.table === name);

function requestForm(over: Record<string, string> = {}) {
  const form = new FormData();
  const values = { name: 'Aina Binti Ali', phone: '012-345 6789', agree: 'on', vehicle_id: CAR_ID, from: '2031-01-03T10:00', to: '2031-01-05T10:00', locale: 'en', pickup: 'host', return: 'host', expected_total: '123500', ...over };
  for (const [key, value] of Object.entries(values)) if (value !== '') form.set(key, value);
  return form;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.user = RENTER;
  state.launch = { paymentMode: 'test', bookingsOpen: true, provider: 'billplz', backup: null, methods: ['billplz'] };
  state.stripeArgs = null;
  state.stripeOptions = null;
  state.stripeFails = false;
  state.bills = [];
  state.billState = {};
});

describe('sending a request', () => {
  const ok: FakeHandler = (call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: { booking_id: BOOKING_ID, reference: 'BCR-REQ1' } } : {});

  it('holds the dates with no payment and sends the renter to the request\'s page', async () => {
    const fake = withClient(ok);
    await expect(sendRequest(requestForm())).rejects.toThrow(`REDIRECT /bookings/${BOOKING_ID}?requested=1`);
    expect(rpc(fake.calls, 'book_vehicle')[0].payload).toEqual({
      p_vehicle_id: CAR_ID,
      p_starts_at: '2031-01-03T02:00:00.000Z',
      p_ends_at: '2031-01-05T02:00:00.000Z',
      p_name: 'Aina Binti Ali',
      p_email: 'aina@example.test',
      p_phone: '012-345 6789',
      p_locale: 'en',
      p_renter_id: RENTER.id,
      p_cancellation_terms: 'The terms',
      p_mode: 'request',
      p_trip: { pickup: { place: 'host' }, return: { place: 'host' } },
      p_expected_total_sen: 123500,
    });
    expect(rpc(fake.calls, 'create_vehicle_request')).toEqual([]);
    // Nothing is charged: no hold for a payment, no checkout of either provider.
    expect(rpc(fake.calls, 'create_vehicle_hold')).toEqual([]);
    expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
    expect(state.bills).toEqual([]);
    expect(state.stripeArgs).toBeNull();
    // The name and phone are remembered; the database wrote the audit entry, so no second one is written here.
    expect(fake.calls.find((c) => c.table === 'profiles' && c.op === 'update')?.payload).toEqual({ full_name: 'Aina Binti Ali', phone: '012-345 6789' });
    expect(audit).not.toHaveBeenCalled();
  });

  it('asks for an account first', async () => {
    state.user = null;
    const fake = withClient(ok);
    expect(await sendRequest(requestForm())).toMatchObject({ error: 'SIGN_IN_REQUIRED' });
    expect(rpc(fake.calls, 'book_vehicle')).toEqual([]);
  });

  it('asks for a name, a phone number and agreement to the terms, as a checkout does', async () => {
    const fake = withClient(ok);
    expect(await sendRequest(requestForm({ agree: '' }))).toMatchObject({ fieldErrors: { agree: 'agree' } });
    expect(await sendRequest(requestForm({ phone: 'call me' }))).toMatchObject({ fieldErrors: { phone: 'phone' }, values: { phone: 'call me' } });
    expect(await sendRequest(requestForm({ name: 'A' }))).toMatchObject({ fieldErrors: { name: 'name' } });
    expect(await sendRequest(requestForm({ from: 'soon' }))).toMatchObject({ error: 'INVALID_PERIOD' });
    expect(rpc(fake.calls, 'book_vehicle')).toEqual([]);
  });

  it('is refused while bookings are closed or payments cannot be taken', async () => {
    const fake = withClient(ok);
    state.launch = { ...state.launch, bookingsOpen: false };
    expect(await sendRequest(requestForm())).toMatchObject({ error: 'BOOKINGS_CLOSED' });
    state.launch = { ...state.launch, bookingsOpen: true, paymentMode: 'unconfigured' };
    expect(await sendRequest(requestForm())).toMatchObject({ error: 'PAYMENT_UNAVAILABLE' });
    expect(rpc(fake.calls, 'book_vehicle')).toEqual([]);
  });

  it('gives back the database\'s refusal, with what was typed', async () => {
    for (const code of ['TOO_MANY_HOLDS', 'INSTANT_ONLY', 'TOO_LATE_TO_REQUEST', 'UNAVAILABLE', 'LEAD_TIME', 'OWN_VEHICLE', 'KLIA_UNAVAILABLE', 'FLIGHT_TIME']) {
      const fake = withClient((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { error: { message: code } } : {}));
      expect(await sendRequest(requestForm()), code).toEqual({ error: code, values: { name: 'Aina Binti Ali', email: 'aina@example.test', phone: '012-345 6789' } });
      expect(fake.calls.some((c) => c.table === 'profiles')).toBe(false);
    }
  });

  it('tells the renter the price changed, with the new total, and sends nothing to the host', async () => {
    const fake = withClient((call) => {
      // The agreement in force names the places in both languages, so KLIA may be offered.
      if (call.table === 'agreement_templates') return { data: ['ms', 'en'].map((locale) => ({ locale, version: 4, status: 'published', body: '{{pickup_place}} {{return_place}} {{delivery_fees}}' })) };
      if (call.op === 'rpc' && call.table === 'book_vehicle') return { error: { message: 'PRICE_CHANGED' } };
      if (call.op === 'rpc' && call.table === 'quote_trip') return { data: { total_sen: 131450 } };
      if (call.op === 'rpc' && call.table === 'vehicle_is_available') return { data: true };
      return {};
    });
    expect(await sendRequest(requestForm({ return: 'klia_t2' }))).toEqual({
      error: 'PRICE_CHANGED',
      newTotalSen: 131450,
      values: { name: 'Aina Binti Ali', email: 'aina@example.test', phone: '012-345 6789' },
    });
    expect(rpc(fake.calls, 'quote_trip')[0].payload).toMatchObject({ p_trip: { pickup: { place: 'host' }, return: { place: 'klia_t2' } } });
    expect(fake.calls.some((c) => c.table === 'profiles')).toBe(false);
  });
});

describe('answering a request', () => {
  const HOST = { id: '44444444-4444-4444-8444-444444444444', email: 'host@example.test', role: 'renter' as const };
  const answering = (result: { data?: unknown; error?: unknown }) => withClient((call) => (call.op === 'rpc' && call.table === 'respond_to_request' ? result : {}));

  it('accepts as the actor given, and refreshes the pages that show it', async () => {
    const fake = answering({ data: 'accepted' });
    const result = await answerRequest(BOOKING_ID, true, HOST);
    expect(result.ok?.[1]).toBe('Request accepted. The renter is told and must pay before the payment window closes.');
    expect(rpc(fake.calls, 'respond_to_request')[0].payload).toEqual({ p_booking_id: BOOKING_ID, p_accept: true, p_actor: HOST.id });
    expect(revalidatePath).toHaveBeenCalledWith(`/host/bookings/${BOOKING_ID}`);
    expect(revalidatePath).toHaveBeenCalledWith(`/bookings/${BOOKING_ID}`);
    expect(revalidatePath).toHaveBeenCalledWith(`/admin/bookings/${BOOKING_ID}`);
    // respond_to_request writes the audit entry.
    expect(audit).not.toHaveBeenCalled();
  });

  it('declines', async () => {
    const fake = answering({ data: 'declined' });
    expect((await answerRequest(BOOKING_ID, false, HOST)).ok?.[1]).toBe('Request declined and its dates released. The renter is told.');
    expect(rpc(fake.calls, 'respond_to_request')[0].payload).toMatchObject({ p_accept: false });
  });

  it('says so when the request can no longer be answered', async () => {
    answering({ data: 'too_late' });
    expect((await answerRequest(BOOKING_ID, true, HOST)).error).toEqual(['Permintaan ini tidak lagi boleh dijawab.', 'This request can no longer be answered.']);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('passes on the database\'s refusal of anyone but the car\'s host or an admin', async () => {
    answering({ error: { message: 'NOT_ALLOWED' } });
    expect((await answerRequest(BOOKING_ID, true, HOST)).error?.[1]).toBe('Only the host of this car or an admin can answer this request.');
    answering({ error: { message: 'NOT_FOUND' } });
    expect((await answerRequest(BOOKING_ID, true, HOST)).error?.[1]).toBe('Record not found.');
  });

  it('refuses a booking id that is not one, without asking the database', async () => {
    const fake = answering({ data: 'accepted' });
    expect((await answerRequest('not-a-booking', true, HOST)).error?.[1]).toBe('Please check the fields you entered.');
    expect(fake.calls).toEqual([]);
  });
});

describe('lapsing requests', () => {
  it('returns how many lapsed, and fails loudly when the database does', async () => {
    withClient((call) => (call.table === 'lapse_requests' ? { data: 3 } : {}));
    expect(await lapseRequests()).toBe(3);
    withClient((call) => (call.table === 'lapse_requests' ? { error: { code: '08006' } } : {}));
    await expect(lapseRequests()).rejects.toThrow('requests not lapsed: 08006');
  });
});

describe('paying for an accepted request', () => {
  const accepted = (over: Record<string, unknown> = {}) => ({
    id: BOOKING_ID,
    reference: 'BCR-REQ1',
    renter_id: RENTER.id,
    customer_email: RENTER.email,
    customer_name: 'Aina Binti Ali',
    locale: 'ms',
    status: 'pending_payment',
    approval_status: 'accepted',
    payment_status: 'unpaid',
    pay_by: hours(6),
    model_id: 'model-1',
    rental_total_sen: 70000,
    service_fee_sen: 3500,
    deposit_sen: 50000,
    deposit_online: true,
    total_sen: 123500,
    days: 2,
    starts_at: '2031-01-03T02:00:00Z',
    ends_at: '2031-01-05T02:00:00Z',
    ...over,
  });
  type Row = { provider: string; checkout_session_id: string; status?: string };
  /** The booking as given; `open` are the payment rows still open or processing (oldest first), before and after the new checkout. */
  function paying(booking: Record<string, unknown>, open: { before?: Row[]; after?: Row[] } = {}) {
    const withStatus = (rows: Row[] = []) => rows.map((row) => ({ status: 'open', ...row }));
    let inserted = false;
    return withClient((call) => {
      if (call.table === 'bookings' && call.op === 'select') return { data: booking };
      if (call.table === 'vehicle_models') return { data: { name: 'Nissan Serena' } };
      if (call.table === 'payments' && call.op === 'insert') {
        inserted = true;
        return {};
      }
      if (call.table === 'payments' && call.op === 'select' && hasFilter(call, 'in', 'status')) return { data: inserted ? withStatus(open.after) : withStatus(open.before) };
      if (call.table === 'payments' && call.op === 'select') return { data: { booking_id: BOOKING_ID }, count: 1 };
      return {};
    });
  }
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (err) {
      return err instanceof PayRefused ? err.code : `not refused: ${String(err)}`;
    }
    return 'not refused';
  };

  it('starts a Billplz bill for the booking\'s total and records it, once the host has accepted', async () => {
    const fake = paying(accepted());
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER)).toBe('https://billplz.test/bills/bill_1');
    expect(fake.calls.find((c) => c.table === 'payments' && c.op === 'insert')?.payload).toMatchObject({ booking_id: BOOKING_ID, provider: 'billplz', checkout_session_id: 'bill_1', amount_sen: 123500, status: 'open' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'request.checkout_created', bookingId: BOOKING_ID, metadata: expect.objectContaining({ provider: 'billplz', total_sen: 123500 }) }));
  });

  it('ends a Stripe session three minutes before the payment window closes, under a key of its own', async () => {
    state.launch = { ...state.launch, provider: 'stripe', methods: ['stripe'] };
    const payBy = hours(6);
    paying(accepted({ pay_by: payBy }));
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER)).toBe('https://checkout.stripe.test/cs_test_1');
    expect(state.stripeArgs?.expires_at).toBe(Math.floor((new Date(payBy).getTime() - 3 * 60_000) / 1000));
    expect(state.stripeOptions).toEqual({ idempotencyKey: `request-checkout-${BOOKING_ID}-1` });
  });

  it('keeps a Stripe session within Stripe\'s 24 hours when the window is longer', async () => {
    state.launch = { ...state.launch, provider: 'stripe', methods: ['stripe'] };
    paying(accepted({ pay_by: hours(48) }));
    await payForAcceptedRequest(BOOKING_ID, RENTER);
    const end = state.stripeArgs?.expires_at as number;
    expect(end).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 24 * 3600 - 60);
    expect(end).toBeGreaterThan(Math.floor(Date.now() / 1000) + 23 * 3600);
  });

  it('starts only the provider the renter chose, whichever is the primary', async () => {
    state.launch = { ...state.launch, provider: 'billplz', backup: 'stripe', methods: ['billplz', 'stripe'] };
    paying(accepted({ pay_by: hours(6) }));
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe')).toBe('https://checkout.stripe.test/cs_test_1');
    expect(state.bills).toEqual([]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'request.checkout_created', metadata: expect.objectContaining({ provider: 'stripe' }) }));
  });

  it('starts the chosen Billplz bill and never a Stripe session', async () => {
    state.launch = { ...state.launch, provider: 'stripe', backup: 'billplz', methods: ['stripe', 'billplz'] };
    paying(accepted());
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER, 'billplz')).toBe('https://billplz.test/bills/bill_1');
    expect(state.stripeArgs).toBeNull();
  });

  it('does not swap a chosen provider that fails for the other, and says which one failed', async () => {
    state.launch = { ...state.launch, provider: 'stripe', backup: 'billplz', methods: ['stripe', 'billplz'] };
    state.stripeFails = true;
    paying(accepted({ pay_by: hours(6) }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = await payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe').catch((e: unknown) => e);
    logged.mockRestore();
    expect(error).toBeInstanceOf(PayRefused);
    expect(error).toMatchObject({ code: 'METHOD_UNAVAILABLE', method: 'stripe' });
    expect(state.bills).toEqual([]);
  });

  it('says the chosen card cannot be used, rather than that the window closed, when only the card is out of time', async () => {
    state.launch = { ...state.launch, provider: 'billplz', backup: 'stripe', methods: ['billplz', 'stripe'] };
    paying(accepted({ pay_by: hours(0.5) }));
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe'))).toBe('METHOD_UNAVAILABLE');
    expect(state.bills).toEqual([]);
  });

  it('falls back to the backup when no choice was made', async () => {
    state.launch = { ...state.launch, provider: 'stripe', backup: 'billplz', methods: ['stripe', 'billplz'] };
    state.stripeFails = true;
    paying(accepted({ pay_by: hours(6) }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER)).toBe('https://billplz.test/bills/bill_1');
    logged.mockRestore();
  });

  it('ignores a choice the site does not offer', async () => {
    paying(accepted());
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe')).toBe('https://billplz.test/bills/bill_1');
    expect(state.stripeArgs).toBeNull();
  });

  it('does not start a Stripe session that Stripe would make outlive the window, and says the window is closing', async () => {
    state.launch = { ...state.launch, provider: 'stripe', methods: ['stripe'] };
    paying(accepted({ pay_by: hours(0.5) }));
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAY_WINDOW_CLOSED');
    expect(state.stripeArgs).toBeNull();
  });

  it('refuses to start any payment with less than five minutes left', async () => {
    const fake = paying(accepted({ pay_by: new Date(Date.now() + 4 * 60_000).toISOString() }));
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAY_WINDOW_CLOSED');
    expect(state.bills).toEqual([]);
    expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
  });

  it('refuses a request that is not accepted and held, and anyone else\'s booking', async () => {
    for (const [over, code] of [
      [{ approval_status: 'pending', pay_by: null }, 'NOT_PAYABLE'],
      [{ approval_status: 'declined' }, 'NOT_PAYABLE'],
      [{ approval_status: 'lapsed' }, 'NOT_PAYABLE'],
      [{ approval_status: 'not_required' }, 'NOT_PAYABLE'],
      [{ status: 'expired' }, 'NOT_PAYABLE'],
      [{ status: 'confirmed', payment_status: 'paid' }, 'NOT_PAYABLE'],
      [{ renter_id: 'someone-else' }, 'NOT_FOUND'],
    ] as const) {
      paying(accepted(over));
      expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER)), JSON.stringify(over)).toBe(code);
    }
    expect(await refusal(payForAcceptedRequest('not-a-booking', RENTER))).toBe('NOT_FOUND');
    expect(state.bills).toEqual([]);
  });

  it('reopens the checkout already started for the booking instead of starting another', async () => {
    const fake = paying(accepted(), { before: [{ provider: 'billplz', checkout_session_id: 'bill_old' }] });
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER)).toBe('https://billplz.test/bills/bill_old');
    expect(state.bills).toEqual([]);
    expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
  });

  describe('when the renter picks a method and a checkout is already open', () => {
    const both = () => {
      state.launch = { ...state.launch, provider: 'billplz', backup: 'stripe', methods: ['billplz', 'stripe'] };
    };
    const old = { before: [{ provider: 'billplz', checkout_session_id: 'bill_old' }] };

    it('reopens it when the pick is the same provider, or when nothing was picked', async () => {
      both();
      const fake = paying(accepted({ pay_by: hours(6) }), old);
      expect(await payForAcceptedRequest(BOOKING_ID, RENTER, 'billplz')).toBe('https://billplz.test/bills/bill_old');
      expect(await payForAcceptedRequest(BOOKING_ID, RENTER)).toBe('https://billplz.test/bills/bill_old');
      expect(deleteBill).not.toHaveBeenCalled();
      expect(state.stripeArgs).toBeNull();
      expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
    });

    it('closes it and starts the checkout of the other provider when the pick is the other provider', async () => {
      both();
      deleteBill.mockImplementationOnce(async (id: string) => {
        state.billState[id] = { state: 'deleted', paid: false };
        return true;
      });
      const fake = paying(accepted({ pay_by: hours(6) }), old);
      expect(await payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe')).toBe('https://checkout.stripe.test/cs_test_1');
      expect(deleteBill).toHaveBeenCalledWith('bill_old');
      expect(state.bills).toEqual([]);
      expect(fake.calls.find((c) => c.table === 'payments' && c.op === 'insert')?.payload).toMatchObject({ provider: 'stripe', checkout_session_id: 'cs_test_1' });
      // The old bill is marked ended, as for any closed checkout.
      expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'update' && hasFilter(c, 'eq', 'checkout_session_id', 'bill_old'))).toBe(true);
    });

    it('starts nothing and says the first payment is still open when the provider will not close it', async () => {
      both();
      deleteBill.mockImplementationOnce(async () => false);
      const fake = paying(accepted({ pay_by: hours(6) }), old);
      const error = await payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PayRefused);
      expect(error).toMatchObject({ code: 'CHECKOUT_OPEN', method: 'billplz' });
      expect(state.stripeArgs).toBeNull();
      expect(state.bills).toEqual([]);
      expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
    });

    it('starts nothing when the first payment cannot be checked after the close', async () => {
      both();
      deleteBill.mockImplementationOnce(async (id: string) => {
        state.billState[id] = 'unreachable';
        return true;
      });
      paying(accepted({ pay_by: hours(6) }), old);
      expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe'))).toBe('CHECKOUT_OPEN');
      expect(state.stripeArgs).toBeNull();
    });

    it('starts nothing, and closes nothing, when the first payment was made meanwhile', async () => {
      both();
      state.billState = { bill_old: { state: 'paid', paid: true } };
      const fake = paying(accepted({ pay_by: hours(6) }), old);
      expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER, 'stripe'))).toBe('PAYMENT_STARTED');
      expect(deleteBill).not.toHaveBeenCalled();
      expect(state.stripeArgs).toBeNull();
      expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
    });
  });

  it('never starts a second checkout while the first may still be paid or cannot be checked', async () => {
    state.billState = { bill_old: { state: 'paid', paid: true } };
    paying(accepted(), { before: [{ provider: 'billplz', checkout_session_id: 'bill_old' }] });
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAYMENT_STARTED');
    state.billState = { bill_old: 'unreachable' };
    paying(accepted(), { before: [{ provider: 'billplz', checkout_session_id: 'bill_old' }] });
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAYMENT_UNAVAILABLE');
    expect(state.bills).toEqual([]);
  });

  it('keeps the first of two checkouts started at the same moment and closes the other', async () => {
    const fake = paying(accepted(), {
      after: [
        { provider: 'billplz', checkout_session_id: 'bill_other_tab' },
        { provider: 'billplz', checkout_session_id: 'bill_1' },
      ],
    });
    expect(await payForAcceptedRequest(BOOKING_ID, RENTER)).toBe('https://billplz.test/bills/bill_other_tab');
    expect(deleteBill).toHaveBeenCalledWith('bill_1');
    const closed = fake.calls.find((c) => c.table === 'payments' && c.op === 'update');
    expect(closed?.payload).toEqual({ status: 'expired' });
    expect(closed && hasFilter(closed, 'eq', 'checkout_session_id', 'bill_1')).toBe(true);
  });

  it('never starts a second checkout while a delayed payment is processing', async () => {
    // The booking already says processing (the Stripe session completed with a delayed method).
    paying(accepted({ payment_status: 'processing' }));
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAYMENT_STARTED');
    // The checkout row says processing before the booking does.
    const fake = paying(accepted(), { before: [{ provider: 'stripe', checkout_session_id: 'cs_slow', status: 'processing' }] });
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAYMENT_STARTED');
    // A payment flagged for the admin is a payment too.
    paying(accepted({ payment_status: 'needs_attention' }));
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAYMENT_STARTED');
    expect(state.stripeArgs).toBeNull();
    expect(state.bills).toEqual([]);
    expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'insert')).toBe(false);
  });

  it('closes only open checkouts beside the kept one, never one being processed', async () => {
    paying(accepted(), {
      after: [
        { provider: 'billplz', checkout_session_id: 'bill_other_tab' },
        { provider: 'stripe', checkout_session_id: 'cs_slow', status: 'processing' },
        { provider: 'billplz', checkout_session_id: 'bill_1' },
      ],
    });
    await payForAcceptedRequest(BOOKING_ID, RENTER);
    expect(deleteBill.mock.calls.map(([id]) => id)).toEqual(['bill_1']);
  });

  it('is refused while payments cannot be taken', async () => {
    state.launch = { ...state.launch, paymentMode: 'unconfigured' };
    paying(accepted());
    expect(await refusal(payForAcceptedRequest(BOOKING_ID, RENTER))).toBe('PAYMENT_UNAVAILABLE');
  });
});
