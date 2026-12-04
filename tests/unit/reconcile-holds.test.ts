import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { fakeSupabase, hasFilter, type FakeCall, type FakeHandler } from './fake-supabase';

type BillState = 'due' | 'paid' | 'deleted';
const state = vi.hoisted(() => ({
  client: null as unknown,
  bills: {} as Record<string, 'due' | 'paid' | 'deleted'>,
  /** Bills Billplz refuses to delete (the request fails). */
  undeletable: new Set<string>(),
  sessions: {} as Record<string, { status: 'open' | 'complete' | 'expired'; payment_status: 'paid' | 'unpaid'; booking: string }>,
}));
const deleteBill = vi.hoisted(() =>
  vi.fn(async (id: string) => {
    if (state.undeletable.has(id)) throw new Error('Billplz could not delete the bill (503)');
    state.bills[id] = 'deleted';
    return true;
  }),
);
const expireSession = vi.hoisted(() =>
  vi.fn(async (id: string) => {
    state.sessions[id].status = 'expired';
  }),
);
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/billplz', () => ({
  billplzBaseUrl: () => 'https://billplz.test',
  createBill: vi.fn(),
  deleteBill,
  getBill: async (id: string) => ({ id, collection_id: 'c', amount: 100, paid_amount: 0, url: `https://billplz.test/bills/${id}`, state: state.bills[id], paid: state.bills[id] === 'paid' }),
}));
vi.mock('stripe', () => {
  class Stripe {
    checkout = {
      sessions: {
        retrieve: async (id: string) => ({ id, ...state.sessions[id], client_reference_id: state.sessions[id].booking, metadata: {}, payment_intent: null, amount_total: 100, livemode: false, url: null }),
        expire: expireSession,
      },
    };
    static errors = { StripeError: class extends Error {} };
  }
  return { default: Stripe };
});

process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
const { applyBillplzBill, handleStripeEvent, reconcileExpiredHolds, syncCheckoutSession } = await import('@/lib/payments');

beforeEach(() => {
  vi.clearAllMocks();
  state.bills = {};
  state.undeletable = new Set();
  state.sessions = {};
});

const rpcNames = (calls: FakeCall[]) => calls.filter((c) => c.op === 'rpc').map((c) => c.table);

/**
 * One expired hold of booking b1, with these checkouts (newest first, as the expiry reads them) and this approval
 * status. `releasedIfDue` is what release_hold_if_due answers.
 */
function expiredHold(checkouts: { provider: string; checkout_session_id: string; status: string }[], approval = 'not_required', releasedIfDue = true) {
  const handler: FakeHandler = (call) => {
    if (call.table === 'occupancy') return { data: [{ booking_id: 'b1' }] };
    if (call.table === 'payments' && call.op === 'select' && hasFilter(call, 'eq', 'booking_id')) return { data: checkouts };
    if (call.table === 'payments' && call.op === 'select') return { data: { booking_id: 'b1', status: checkouts.find((c) => hasFilter(call, 'eq', 'checkout_session_id', c.checkout_session_id))?.status } };
    if (call.table === 'bookings' && call.op === 'select') return { data: { approval_status: approval } };
    if (call.table === 'release_booking_hold') return { data: true };
    if (call.table === 'release_hold_if_due') return { data: releasedIfDue };
    return {};
  };
  const fake = fakeSupabase(handler);
  state.client = fake.client;
  return fake;
}

describe('releasing expired holds that never had a checkout', () => {
  it('releases each only if it is still due, and counts only those released', async () => {
    // b2's hold was extended after the listing (its host accepted the request): the database keeps it.
    const released: Record<string, boolean> = { b1: true, b2: false };
    const fake = fakeSupabase((call) => {
      if (call.table === 'occupancy') return { data: Object.keys(released).map((booking_id) => ({ booking_id })) };
      if (call.table === 'payments') return { data: [] };
      if (call.op === 'rpc' && call.table === 'release_hold_if_due') return { data: released[(call.payload as { p_booking_id: string }).p_booking_id] };
      return {};
    });
    state.client = fake.client;
    expect(await reconcileExpiredHolds()).toEqual({ checked: 2, released: 1, paid: 0, processing: 0 });
    expect(fake.calls.filter((c) => c.op === 'rpc').map((c) => [c.table, c.payload])).toEqual([
      ['release_hold_if_due', { p_booking_id: 'b1', p_payment_status: 'expired' }],
      ['release_hold_if_due', { p_booking_id: 'b2', p_payment_status: 'expired' }],
    ]);
  });
});

describe('releasing an expired hold with checkouts', () => {
  const bill = (id: string, status = 'open') => ({ provider: 'billplz', checkout_session_id: id, status });

  it('closes every open checkout of the booking at Billplz before it releases the hold, once', async () => {
    state.bills = { bill_new: 'due', bill_old: 'due' };
    const fake = expiredHold([bill('bill_new'), bill('bill_old')]);
    expect(await reconcileExpiredHolds()).toEqual({ checked: 1, released: 1, paid: 0, processing: 0 });
    expect(deleteBill.mock.calls.map(([id]) => id)).toEqual(['bill_new', 'bill_old']);
    expect(state.bills).toEqual({ bill_new: 'deleted', bill_old: 'deleted' });
    expect(rpcNames(fake.calls)).toEqual(['release_booking_hold']);
  });

  it('does the same for an accepted request, released only through the guard that checks it is still due', async () => {
    state.bills = { bill_new: 'due', bill_old: 'due' };
    const fake = expiredHold([bill('bill_new'), bill('bill_old')], 'accepted');
    expect(await reconcileExpiredHolds()).toMatchObject({ released: 1 });
    expect(state.bills).toEqual({ bill_new: 'deleted', bill_old: 'deleted' });
    expect(rpcNames(fake.calls)).toEqual(['release_hold_if_due']);
  });

  it('keeps the hold this run when one checkout cannot be closed, and says so', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.bills = { bill_new: 'due', bill_old: 'due' };
    state.undeletable = new Set(['bill_old']);
    const fake = expiredHold([bill('bill_new'), bill('bill_old')]);
    expect(await reconcileExpiredHolds()).toEqual({ checked: 1, released: 0, paid: 0, processing: 0 });
    expect(deleteBill).toHaveBeenCalledTimes(2);
    expect(rpcNames(fake.calls)).toEqual([]);
    expect(logged).toHaveBeenCalledWith('[reconcile] a checkout could not be closed; the hold is kept', 'b1');
    logged.mockRestore();
  });

  it('leaves a checkout already closed (marked expired) alone and closes the one still open', async () => {
    state.bills = { bill_kept: 'due', bill_extra: 'deleted' };
    const fake = expiredHold([bill('bill_extra', 'expired'), bill('bill_kept')], 'accepted');
    expect(await reconcileExpiredHolds()).toMatchObject({ released: 1 });
    expect(deleteBill.mock.calls.map(([id]) => id)).toEqual(['bill_kept']);
    expect(rpcNames(fake.calls)).toEqual(['release_hold_if_due']);
  });

  it('never releases the hold while a delayed payment is processing, for an instant booking or a request, and closes nothing', async () => {
    for (const approval of ['not_required', 'accepted']) {
      state.sessions = { cs_slow: { status: 'complete', payment_status: 'unpaid', booking: 'b1' } };
      const fake = expiredHold([{ provider: 'stripe', checkout_session_id: 'cs_slow', status: 'processing' }], approval);
      expect(await reconcileExpiredHolds(), approval).toEqual({ checked: 1, released: 0, paid: 0, processing: 1 });
      expect(expireSession).not.toHaveBeenCalled();
      expect(rpcNames(fake.calls), approval).toEqual([]);
    }
  });

  it('checks the latest checkout as before when all have ended, and releases the hold', async () => {
    state.sessions = { cs_done: { status: 'expired', payment_status: 'unpaid', booking: 'b1' } };
    const fake = expiredHold([{ provider: 'stripe', checkout_session_id: 'cs_done', status: 'expired' }], 'accepted');
    expect(await reconcileExpiredHolds()).toMatchObject({ released: 1 });
    expect(rpcNames(fake.calls)).toEqual(['release_hold_if_due']);
  });
});

describe('a checkout that can no longer be paid', () => {
  const deleted = { id: 'bill_1', collection_id: 'c', paid: false, state: 'deleted' as BillState, amount: 100, paid_amount: 0, url: '' };
  function withBooking(approval: string, releasedIfDue: boolean, readError = false) {
    const fake = fakeSupabase((call) => {
      if (call.table === 'payments' && call.op === 'select') return { data: { booking_id: 'b1' } };
      if (call.table === 'bookings' && call.op === 'select') return readError ? { error: { code: '08006' } } : { data: { approval_status: approval } };
      if (call.table === 'release_hold_if_due') return { data: releasedIfDue };
      return {};
    });
    state.client = fake.client;
    return fake;
  }

  it('releases an instant hold at once, as before', async () => {
    const fake = withBooking('not_required', false);
    expect(await applyBillplzBill(deleted)).toBe('expired');
    expect(rpcNames(fake.calls)).toEqual(['release_booking_hold']);
  });

  it('keeps an accepted request held until its payment window closes, and stops offering the ended checkout', async () => {
    const fake = withBooking('accepted', false);
    expect(await applyBillplzBill(deleted)).toBe('expired');
    expect(rpcNames(fake.calls)).toEqual(['release_hold_if_due']);
    const marked = fake.calls.find((c) => c.table === 'payments' && c.op === 'update');
    expect(marked?.payload).toEqual({ status: 'expired' });
  });

  it('releases an accepted request whose payment window has closed', async () => {
    const fake = withBooking('accepted', true);
    expect(await applyBillplzBill(deleted)).toBe('expired');
    expect(rpcNames(fake.calls)).toEqual(['release_hold_if_due']);
    expect(fake.calls.some((c) => c.table === 'payments' && c.op === 'update')).toBe(false);
  });

  it('releases nothing when the booking cannot be read, and fails so it is tried again', async () => {
    const fake = withBooking('accepted', true, true);
    await expect(applyBillplzBill(deleted)).rejects.toThrow('booking not read');
    expect(rpcNames(fake.calls)).toEqual([]);
  });
});

describe('a delayed payment that failed', () => {
  const failedEvent = { id: 'evt_1', type: 'checkout.session.async_payment_failed', data: { object: { id: 'cs_slow', client_reference_id: 'b1', metadata: {} } } } as unknown as Stripe.Event;
  function withBooking(approval: string, releasedIfDue: boolean) {
    const fake = fakeSupabase((call) => {
      if (call.table === 'payment_events') return {};
      if (call.table === 'bookings' && call.op === 'select') return { data: { approval_status: approval } };
      if (call.table === 'release_hold_if_due') return { data: releasedIfDue };
      return {};
    });
    state.client = fake.client;
    return fake;
  }

  it('releases an instant hold with the payment marked failed, as before', async () => {
    const fake = withBooking('not_required', false);
    expect(await handleStripeEvent(failedEvent)).toBe('failed');
    expect(fake.calls.filter((c) => c.op === 'rpc').map((c) => [c.table, c.payload])).toEqual([
      ['release_booking_hold', { p_booking_id: 'b1', p_payment_status: 'failed' }],
    ]);
  });

  it('keeps an accepted request held inside its window, marks the payment failed and makes the booking unpaid again, so the renter can pay again', async () => {
    const fake = withBooking('accepted', false);
    expect(await handleStripeEvent(failedEvent)).toBe('failed');
    expect(fake.calls.filter((c) => c.op === 'rpc').map((c) => [c.table, c.payload])).toEqual([
      ['release_hold_if_due', { p_booking_id: 'b1', p_payment_status: 'failed' }],
    ]);
    const row = fake.calls.find((c) => c.table === 'payments' && c.op === 'update');
    expect(row?.payload).toEqual({ status: 'failed' });
    expect(row && hasFilter(row, 'eq', 'checkout_session_id', 'cs_slow')).toBe(true);
    const unpaid = fake.calls.find((c) => c.table === 'bookings' && c.op === 'update');
    expect(unpaid?.payload).toMatchObject({ payment_status: 'unpaid' });
    expect(unpaid && hasFilter(unpaid, 'eq', 'payment_status', 'processing')).toBe(true);
    expect(unpaid && hasFilter(unpaid, 'eq', 'status', 'pending_payment')).toBe(true);
  });

  it('releases an accepted request whose window has closed', async () => {
    const fake = withBooking('accepted', true);
    await handleStripeEvent(failedEvent);
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('reads the failed session afterwards as ended, never as processing again', async () => {
    state.sessions = { cs_slow: { status: 'complete', payment_status: 'unpaid', booking: 'b1' } };
    const fake = fakeSupabase((call) => (call.table === 'payments' && call.op === 'select' ? { data: { status: 'failed' } } : {}));
    state.client = fake.client;
    expect(await syncCheckoutSession('cs_slow', { release: false })).toBe('expired');
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });
});
