import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, stripeArgs: null as unknown, billplzArgs: null as unknown, methods: ['stripe'] as string[], failStripe: false }));
const getQuote = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => ({ id: 'u1', email: 'aina@example.test' }) }));
vi.mock('@/lib/catalogue', () => ({ errorCode: (message?: string) => message ?? 'FAILED', getQuote }));
vi.mock('@/lib/settings', () => ({
  getLaunchStatus: async () => ({ paymentMode: 'test', bookingsOpen: true, provider: 'stripe', backup: null, methods: state.methods }),
  getSettings: async () => ({}),
  localized: () => '',
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-real-ip': '104.16.1.1', 'cf-connecting-ip': '198.51.100.40', 'x-forwarded-for': `192.0.2.${Math.floor(Math.random() * 250)}` }) }));
vi.mock('@/lib/billplz', () => ({
  billplzBaseUrl: () => 'https://billplz.test',
  createBill: async (args: unknown) => {
    state.billplzArgs = args;
    return { id: 'bill_1', url: 'https://billplz.test/bills/bill_1' };
  },
  deleteBill: vi.fn(),
  getBill: vi.fn(),
}));
vi.mock('stripe', () => {
  class Stripe {
    checkout = {
      sessions: {
        create: async (args: unknown) => {
          if (state.failStripe) throw new Error('stripe is down');
          state.stripeArgs = args;
          return { id: 'cs_test_1', url: 'https://checkout.stripe.test/cs_test_1', livemode: false };
        },
      },
    };
    static errors = { StripeError: class extends Error {} };
  }
  return { default: Stripe };
});

process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
const { createCheckout } = await import('@/lib/payments');
const { startCheckout } = await import('@/app/(site)/book/actions');
const { ADDRESS_LOOKUPS_PER_MINUTE, addressLookupAllowed } = await import('@/lib/trip');

const booking = {
  id: 'b1',
  reference: 'BCR-TEST22',
  customer_email: 'aina@example.test',
  rental_total_sen: 70000,
  service_fee_sen: 3500,
  deposit_sen: 50000,
  deposit_online: true,
  pickup_fee_sen: 0,
  return_fee_sen: 0,
  total_sen: 123500,
  days: 2,
  starts_at: '2031-01-03T02:00:00Z',
  ends_at: '2031-01-05T02:00:00Z',
};
const input = (over: Partial<typeof booking> = {}) => ({ booking: { ...booking, ...over }, customerName: 'Aina Binti Ali', modelName: 'Nissan Serena', locale: 'ms' as const, holdMinutes: 30 });

type Line = { price_data: { unit_amount: number; product_data: { name: string } } };
const lines = () => (state.stripeArgs as { line_items: Line[] }).line_items;

function newFake() {
  const fake = fakeSupabase(() => ({}));
  state.client = fake.client;
  return fake;
}
const payment = (fake: ReturnType<typeof newFake>) => fake.calls.find((c) => c.table === 'payments' && c.op === 'insert')?.payload;

beforeEach(() => {
  vi.clearAllMocks();
  state.stripeArgs = null;
  state.billplzArgs = null;
  state.methods = ['stripe'];
  state.failStripe = false;
});

describe('the amount charged at checkout', () => {
  it('charges Stripe the rental, the service fee and the deposit as three lines that add up to the total', async () => {
    const fake = newFake();
    await createCheckout('stripe', input());
    expect(lines().map((l) => l.price_data.unit_amount)).toEqual([70000, 3500, 50000]);
    expect(lines().map((l) => l.price_data.product_data.name)).toEqual(['Sewa Nissan Serena · 2 hari', 'Caj perkhidmatan', 'Deposit boleh dipulangkan']);
    expect(lines().reduce((sum, l) => sum + l.price_data.unit_amount, 0)).toBe(123500);
    expect(payment(fake)).toMatchObject({ provider: 'stripe', checkout_session_id: 'cs_test_1', amount_sen: 123500 });
  });

  it('names the lines in English for an English renter', async () => {
    newFake();
    await createCheckout('stripe', { ...input(), locale: 'en' });
    expect(lines().map((l) => l.price_data.product_data.name)).toEqual(['Nissan Serena rental · 2 day(s)', 'Service fee', 'Refundable deposit']);
  });

  it('leaves out a line of nothing', async () => {
    newFake();
    await createCheckout('stripe', input({ service_fee_sen: 0, deposit_sen: 0, total_sen: 70000 }));
    expect(lines().map((l) => l.price_data.unit_amount)).toEqual([70000]);
  });

  it('does not charge a deposit that is taken in person', async () => {
    const fake = newFake();
    await createCheckout('stripe', input({ service_fee_sen: 0, deposit_online: false, total_sen: 70000 }));
    expect(lines().map((l) => l.price_data.unit_amount)).toEqual([70000]);
    expect(payment(fake)).toMatchObject({ amount_sen: 70000 });
  });

  it('refuses, before Stripe charges anything, lines that do not add up to the booking total', async () => {
    const fake = newFake();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The rental, fee and deposit come to 123500, but the booking says 120000.
    await expect(createCheckout('stripe', input({ total_sen: 120000 }))).rejects.toThrow('PAYMENT_UNAVAILABLE');
    expect(state.stripeArgs).toBeNull();
    expect(payment(fake)).toBeUndefined();
    // An in-person deposit is not a line: a total that still counts it is refused too.
    await expect(createCheckout('stripe', input({ deposit_online: false, service_fee_sen: 0, total_sen: 120000 }))).rejects.toThrow('PAYMENT_UNAVAILABLE');
    expect(state.stripeArgs).toBeNull();
    expect(logged).toHaveBeenCalledWith('[payments] checkout lines do not add up to the booking total', 'b1');
    logged.mockRestore();
  });

  it('adds the delivery and collection fees as one line, and the lines still add up to the total', async () => {
    newFake();
    await createCheckout('stripe', input({ pickup_fee_sen: 5000, return_fee_sen: 2950, total_sen: 131450 }));
    expect(lines().map((l) => l.price_data.unit_amount)).toEqual([70000, 3500, 7950, 50000]);
    expect(lines()[2].price_data.product_data.name).toBe('Penghantaran dan pengambilan');
    expect(lines().reduce((sum, l) => sum + l.price_data.unit_amount, 0)).toBe(131450);
    await createCheckout('stripe', { ...input({ pickup_fee_sen: 7950, total_sen: 131450 }), locale: 'en' });
    expect(lines()[2].price_data.product_data.name).toBe('Delivery and collection');
  });

  it('charges Billplz the total, described as before', async () => {
    const fake = newFake();
    await createCheckout('billplz', input());
    expect(state.billplzArgs).toMatchObject({ amountSen: 123500, reference: 'BCR-TEST22' });
    expect((state.billplzArgs as { description: string }).description).toMatch(/^BCR-TEST22 · Sewa Nissan Serena, 2 hari · /);
    expect(payment(fake)).toMatchObject({ provider: 'billplz', checkout_session_id: 'bill_1', amount_sen: 123500 });
  });
});

describe('starting a checkout', () => {
  const held = {
    booking_id: 'b1',
    reference: 'BCR-TEST22',
    hold_minutes: 30,
    quote: { model_name: 'Nissan Serena', days: 2, rental_total_sen: 70000, service_fee_sen: 3500, deposit_sen: 50000, deposit_online: true, pickup_fee_sen: 0, return_fee_sen: 0, delivery_fee_sen: 0, total_sen: 123500 },
  };
  function checkoutForm(over: Record<string, string> = {}) {
    const form = new FormData();
    const values = {
      name: 'Aina Binti Ali',
      phone: '012-345 6789',
      agree: 'on',
      vehicle_id: '11111111-1111-4111-8111-111111111111',
      from: '2031-01-03T10:00',
      to: '2031-01-05T10:00',
      locale: 'ms',
      pickup: 'host',
      return: 'host',
      expected_total: '123500',
      ...over,
    };
    for (const [key, value] of Object.entries(values)) form.set(key, value);
    return form;
  }

  it('records what was charged in the audit trail and sends the renter to pay the total', async () => {
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;

    await expect(startCheckout({}, checkoutForm())).rejects.toThrow('REDIRECT https://checkout.stripe.test/cs_test_1');
    expect(lines().map((l) => l.price_data.unit_amount)).toEqual([70000, 3500, 50000]);
    expect(payment(fake)).toMatchObject({ amount_sen: 123500 });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'booking.hold_created',
        bookingId: 'b1',
        metadata: { provider: 'stripe', rental_total_sen: 70000, service_fee_sen: 3500, deposit_sen: 50000, delivery_fee_sen: 0, total_sen: 123500, pickup_place: 'host', return_place: 'host' },
      }),
    );
  });

  it('books with the trip and the total the renter was shown, never the old hold function', async () => {
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;
    await expect(startCheckout({}, checkoutForm())).rejects.toThrow('REDIRECT');
    const rpcs = fake.calls.filter((c) => c.op === 'rpc');
    expect(rpcs.some((c) => c.table === 'create_vehicle_hold')).toBe(false);
    expect(rpcs.find((c) => c.table === 'book_vehicle')?.payload).toMatchObject({
      p_vehicle_id: '11111111-1111-4111-8111-111111111111',
      p_starts_at: '2031-01-03T02:00:00.000Z',
      p_ends_at: '2031-01-05T02:00:00.000Z',
      p_mode: 'instant',
      p_trip: { pickup: { place: 'host' }, return: { place: 'host' } },
      p_expected_total_sen: 123500,
    });
  });

  // The agreement in force names the places in both languages, so KLIA and an address may be offered.
  const PLACES_READY = ['ms', 'en'].map((locale) => ({ locale, version: 4, status: 'published', body: '{{pickup_place}} {{return_place}} {{delivery_fees}}' }));

  it('refuses a KLIA pickup while the agreement does not name the places, and starts nothing', async () => {
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;
    const result = await startCheckout({}, checkoutForm({ pickup: 'klia_t1', flight: 'MH123', arrives: '2031-01-03T09:00' }));
    expect(result).toMatchObject({ error: 'KLIA_UNAVAILABLE' });
    expect(fake.calls.some((c) => c.table === 'book_vehicle')).toBe(false);
    expect(state.stripeArgs).toBeNull();
  });

  it('sends a KLIA pickup with its flight and the arrival time with its offset', async () => {
    const fake = fakeSupabase((call) =>
      call.table === 'agreement_templates' ? { data: PLACES_READY } : call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {},
    );
    state.client = fake.client;
    await expect(startCheckout({}, checkoutForm({ pickup: 'klia_t1', flight: 'MH123', arrives: '2031-01-03T09:00' }))).rejects.toThrow('REDIRECT');
    expect(fake.calls.find((c) => c.table === 'book_vehicle')?.payload).toMatchObject({
      p_trip: { pickup: { place: 'klia_t1' }, return: { place: 'host' }, flight_number: 'MH123', flight_arrives_at: '2031-01-03T01:00:00.000Z' },
    });
  });

  it('tells the renter the price changed, with the new total, and starts no payment', async () => {
    const fake = fakeSupabase((call) =>
      call.table === 'agreement_templates' ? { data: PLACES_READY } : call.op === 'rpc' && call.table === 'book_vehicle' ? { error: { message: 'PRICE_CHANGED' } } : {},
    );
    state.client = fake.client;
    getQuote.mockResolvedValue({ ok: true, available: true, quote: { total_sen: 131450 } });

    const result = await startCheckout({}, checkoutForm({ pickup: 'klia_t1', flight: 'MH123', arrives: '2031-01-03T09:00' }));
    expect(result).toEqual({ error: 'PRICE_CHANGED', newTotalSen: 131450, values: { name: 'Aina Binti Ali', email: 'aina@example.test', phone: '012-345 6789' } });
    // The new price is the server's quote for the same trip.
    expect(getQuote.mock.calls[0][3]).toMatchObject({ pickup: { place: 'klia_t1' }, flight_number: 'MH123' });
    expect(state.stripeArgs).toBeNull();
    expect(payment(fake)).toBeUndefined();
    expect(audit).not.toHaveBeenCalled();
  });

  it('sends the renter to the provider they chose when both are configured', async () => {
    state.methods = ['stripe', 'billplz'];
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;
    await expect(startCheckout({}, checkoutForm({ method: 'billplz' }))).rejects.toThrow('REDIRECT https://billplz.test/bills/bill_1');
    expect(state.stripeArgs).toBeNull();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ provider: 'billplz' }) }));
  });

  it('does not swap a chosen provider that fails for the other: the hold is released and the renter is told', async () => {
    state.methods = ['stripe', 'billplz'];
    state.failStripe = true;
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await startCheckout({}, checkoutForm({ method: 'stripe' }));
    logged.mockRestore();
    expect(result).toMatchObject({ error: 'METHOD_UNAVAILABLE', method: 'stripe' });
    expect(state.billplzArgs).toBeNull();
    expect(fake.calls.find((c) => c.op === 'rpc' && c.table === 'release_booking_hold')?.payload).toEqual({ p_booking_id: 'b1', p_payment_status: 'failed' });
    expect(audit).not.toHaveBeenCalled();
  });

  it('still tries the backup when no choice was made', async () => {
    state.methods = ['stripe', 'billplz'];
    state.failStripe = true;
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(startCheckout({}, checkoutForm())).rejects.toThrow('REDIRECT https://billplz.test/bills/bill_1');
    logged.mockRestore();
  });

  it('ignores a choice that is not configured', async () => {
    const fake = fakeSupabase((call) => (call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {}));
    state.client = fake.client;
    await expect(startCheckout({}, checkoutForm({ method: 'billplz' }))).rejects.toThrow('REDIRECT https://checkout.stripe.test/cs_test_1');
  });

  it('refuses an address once this client has looked up too many in a minute: no lookup, no hold, no payment', async () => {
    const fake = fakeSupabase((call) =>
      call.table === 'agreement_templates' ? { data: PLACES_READY } : call.op === 'rpc' && call.table === 'book_vehicle' ? { data: held } : {},
    );
    state.client = fake.client;
    const address = { pickup: 'address', pickupPlaceId: 'pl_bangi', return: 'host' } as const;
    for (let i = 0; i < ADDRESS_LOOKUPS_PER_MINUTE; i += 1) await addressLookupAllowed(address);

    const result = await startCheckout({}, checkoutForm({ pickup: 'address', pickup_pid: 'pl_bangi' }));
    expect(result).toEqual({ error: 'TOO_MANY_LOOKUPS', values: { name: 'Aina Binti Ali', email: 'aina@example.test', phone: '012-345 6789' } });
    // The car's home is never read (so Google is never asked), and nothing is held or charged.
    expect(fake.calls.some((c) => c.table === 'vehicles')).toBe(false);
    expect(fake.calls.some((c) => c.table === 'book_vehicle')).toBe(false);
    expect(state.stripeArgs).toBeNull();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a form without the total the renter was shown', async () => {
    const fake = fakeSupabase(() => ({}));
    state.client = fake.client;
    expect(await startCheckout({}, checkoutForm({ expected_total: '' }))).toMatchObject({ error: 'PRICE_CHANGED' });
    expect(fake.calls.some((c) => c.op === 'rpc' && c.table === 'book_vehicle')).toBe(false);
  });
});
