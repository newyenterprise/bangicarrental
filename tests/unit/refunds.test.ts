import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DepositTransaction, Refund } from '@/lib/types';
import { fakeSupabase, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, stripeArgs: null as unknown, stripeStatus: 'succeeded' }));
const enqueueEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('stripe', () => {
  class Stripe {
    refunds = {
      create: async (args: unknown) => {
        state.stripeArgs = args;
        return { id: 're_1', status: state.stripeStatus, failure_reason: null };
      },
    };
    static errors = { StripeError: class extends Error {} };
  }
  return { default: Stripe };
});

process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
const { isCancelledRefund, issueRefund, refundable, waitingForTransfer } = await import('@/lib/refunds');
const { handleStripeEvent } = await import('@/lib/payments');

describe('refunds waiting for a bank transfer, as the renter sees them', () => {
  const payments = [
    { id: 'p-bill', provider: 'billplz' as const },
    { id: 'p-card', provider: 'stripe' as const },
  ];
  const row = (id: string, payment_id: string, status: Refund['status'], failure_reason: string | null = null) => ({ id, payment_id, status, failure_reason });

  it('lists a pending refund of a Billplz or cash payment, and not a card refund', () => {
    const waiting = waitingForTransfer([row('r1', 'p-bill', 'pending'), row('r2', 'p-card', 'pending'), row('r3', 'p-bill', 'succeeded')], payments);
    expect(waiting.map((r) => r.id)).toEqual(['r1']);
  });

  it('stops saying it waits once the admin cancelled it, and tells a cancelled refund from a failed one', () => {
    const cancelled = row('r1', 'p-bill', 'failed', 'cancelled: Wrong amount typed');
    expect(waitingForTransfer([cancelled], payments)).toEqual([]);
    expect(isCancelledRefund(cancelled)).toBe(true);
    expect(isCancelledRefund(row('r2', 'p-card', 'failed', 'card_declined'))).toBe(false);
    expect(isCancelledRefund(row('r3', 'p-bill', 'pending'))).toBe(false);
  });
});

describe('refundable', () => {
  const booking = { rental_total_sen: 24000, service_fee_sen: 1200, deposit_sen: 20000, deposit_online: true, pickup_fee_sen: 0, return_fee_sen: 0 };
  const refund = (purpose: Refund['purpose'], amount_sen: number, status: Refund['status']) => ({ purpose, amount_sen, status });
  const deposit = (kind: DepositTransaction['kind'], amount_sen: number, idempotency_key: string | null = null) => ({ kind, amount_sen, idempotency_key });

  it('counts a succeeded rental refund, a pending deposit refund and a deduction against their own parts', () => {
    const left = refundable(booking, [refund('rental', 10000, 'succeeded'), refund('deposit', 5000, 'pending')], [deposit('collected', 20000), deposit('deduction', 3000)]);
    expect(left).toEqual({ rental: 14000, serviceFee: 1200, deposit: 12000 });
  });

  it('counts deposit returned by hand, but not deposit already returned by a refund', () => {
    const deposits = [deposit('collected', 20000, 'deposit-online:b1'), deposit('returned', 5000, 'hand-return-1')];
    expect(refundable(booking, [], deposits).deposit).toBe(15000);
    // A row a refund made is that refund, counted once.
    const byRefund = [...deposits, deposit('returned', 4000, 'deposit-refund:r1')];
    expect(refundable(booking, [refund('deposit', 4000, 'succeeded')], byRefund).deposit).toBe(11000);
    expect(refundable(booking, [], [deposit('returned', 3000, null)]).deposit).toBe(17000);
  });

  it('ignores a failed refund', () => {
    expect(refundable(booking, [refund('service_fee', 1200, 'failed')], []).serviceFee).toBe(1200);
  });

  it('offers no deposit refund when the deposit was taken at pickup', () => {
    expect(refundable({ ...booking, deposit_online: false }, [], [deposit('collected', 20000)]).deposit).toBe(0);
  });

  it('caps a rental refund at the rental and both delivery fees, less the rental refunds already made', () => {
    const delivered = { ...booking, pickup_fee_sen: 5000, return_fee_sen: 2950 };
    expect(refundable(delivered, [], []).rental).toBe(24000 + 7950);
    expect(refundable(delivered, [refund('rental', 30000, 'succeeded'), refund('rental', 1000, 'failed')], []).rental).toBe(1950);
  });

  it('never goes below zero', () => {
    expect(refundable(booking, [refund('rental', 30000, 'succeeded')], [deposit('deduction', 25000)])).toEqual({ rental: 0, serviceFee: 1200, deposit: 0 });
  });
});

describe('issueRefund', () => {
  type Answers = { provider: string; renterId: string | null; hasBankDetails: boolean };
  const input = { bookingId: 'b1', amountSen: 20000, reason: 'Returned in good order', idempotencyKey: 'key-1', actor: { id: 'admin-1' } as never };

  function setup(answers: Answers) {
    const { client, calls } = fakeSupabase((call: FakeCall): FakeResult => {
      if (call.op === 'rpc' && call.table === 'request_booking_refund') {
        return { data: { refund_id: 'r1', duplicate: false, status: 'pending', provider: answers.provider, payment_intent_id: 'pi_1' } };
      }
      if (call.table === 'bookings') return { data: { renter_id: answers.renterId, customer_email: 'aina@example.test', locale: 'en' } };
      if (call.table === 'renter_bank_details') return { data: answers.hasBankDetails ? { user_id: answers.renterId } : null };
      return {};
    });
    state.client = client;
    return calls;
  }
  const templates = () => enqueueEmail.mock.calls.map(([arg]) => (arg as { template: string }).template);

  beforeEach(() => {
    enqueueEmail.mockReset();
    state.stripeArgs = null;
    state.stripeStatus = 'succeeded';
  });

  it('holds a Billplz refund as pending for a bank transfer and asks a renter with no bank details for them', async () => {
    const calls = setup({ provider: 'billplz', renterId: 'u1', hasBankDetails: false });
    const result = await issueRefund({ ...input, purpose: 'deposit' });
    expect(result).toEqual({ ok: true, duplicate: false, status: 'pending', refundId: 'r1', byTransfer: true });
    expect(state.stripeArgs).toBeNull();
    expect(calls.find((c) => c.op === 'rpc' && c.table === 'request_booking_refund')?.payload).toMatchObject({ p_purpose: 'deposit', p_amount_sen: 20000, p_actor: 'admin-1' });
    // Nothing is marked succeeded and the deposit ledger is untouched until the transfer is recorded.
    expect(calls.some((c) => c.table === 'refunds' && c.op === 'update')).toBe(false);
    expect(calls.some((c) => c.op === 'rpc' && c.table === 'record_deposit_refund')).toBe(false);
    expect(templates()).toEqual(['admin_refund_pending', 'refund_bank_details_needed']);
    expect(enqueueEmail.mock.calls[1][0]).toMatchObject({ to: 'aina@example.test', locale: 'en', data: { amount_sen: 20000, purpose: 'deposit' } });
  });

  it('does not ask a renter who already gave bank details', async () => {
    setup({ provider: 'manual', renterId: 'u1', hasBankDetails: true });
    expect(await issueRefund({ ...input, purpose: 'rental' })).toMatchObject({ ok: true, status: 'pending', byTransfer: true });
    expect(templates()).toEqual(['admin_refund_pending']);
  });

  it('asks a guest booking (no account yet) for bank details', async () => {
    setup({ provider: 'billplz', renterId: null, hasBankDetails: false });
    await issueRefund({ ...input, purpose: 'rental' });
    expect(templates()).toEqual(['admin_refund_pending', 'refund_bank_details_needed']);
  });

  it('refunds a Stripe deposit through the API and records it returned in the deposit ledger', async () => {
    const calls = setup({ provider: 'stripe', renterId: 'u1', hasBankDetails: false });
    expect(await issueRefund({ ...input, purpose: 'deposit' })).toEqual({ ok: true, duplicate: false, status: 'succeeded', refundId: 'r1' });
    expect(state.stripeArgs).toMatchObject({ payment_intent: 'pi_1', amount: 20000, metadata: { refund_row_id: 'r1', purpose: 'deposit' } });
    expect(calls.find((c) => c.op === 'rpc' && c.table === 'record_deposit_refund')?.payload).toEqual({ p_refund_id: 'r1', p_actor: 'admin-1' });
    expect(templates()).toEqual(['refund_issued']);
    // The email names what was returned, and has no transfer reference: it went back to the original payment method.
    expect((enqueueEmail.mock.calls[0][0] as { data: Record<string, unknown> }).data).toEqual({ amount_sen: 20000, reason: input.reason, purpose: 'deposit' });
  });

  it('records no returned deposit for a Stripe rental refund, nor while Stripe is still processing a deposit refund', async () => {
    let calls = setup({ provider: 'stripe', renterId: 'u1', hasBankDetails: false });
    await issueRefund({ ...input, purpose: 'rental' });
    expect(calls.some((c) => c.op === 'rpc' && c.table === 'record_deposit_refund')).toBe(false);
    state.stripeStatus = 'pending';
    calls = setup({ provider: 'stripe', renterId: 'u1', hasBankDetails: false });
    expect(await issueRefund({ ...input, purpose: 'deposit', idempotencyKey: 'key-2' })).toMatchObject({ status: 'pending' });
    expect(calls.some((c) => c.op === 'rpc' && c.table === 'record_deposit_refund')).toBe(false);
  });
});

describe('Stripe refund webhook', () => {
  it('throws, so the event is not recorded and Stripe redelivers it, when the returned deposit cannot be recorded', async () => {
    enqueueEmail.mockReset();
    const { client, calls } = fakeSupabase((call: FakeCall): FakeResult => {
      if (call.table === 'payment_events') return { data: null };
      if (call.table === 'refunds' && call.op === 'select') {
        return { data: { id: 'r1', booking_id: 'b1', purpose: 'deposit', status: 'pending', provider_refund_id: null, amount_sen: 20000, reason: 'Returned' } };
      }
      if (call.op === 'rpc' && call.table === 'record_deposit_refund') return { error: { message: 'connection lost', code: '08006' } };
      return {};
    });
    state.client = client;
    const event = {
      id: 'evt_1',
      type: 'refund.updated',
      data: { object: { id: 're_1', status: 'succeeded', amount: 20000, metadata: { refund_row_id: 'r1' }, failure_reason: null } },
    };
    await expect(handleStripeEvent(event as never)).rejects.toThrow(/record_deposit_refund/);
    expect(calls.some((c) => c.table === 'payment_events' && c.op === 'upsert')).toBe(false);
    expect(enqueueEmail).not.toHaveBeenCalled();
  });
});
