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
const { issueRefund, refundable } = await import('@/lib/refunds');

describe('refundable', () => {
  const booking = { rental_total_sen: 24000, service_fee_sen: 1200, deposit_sen: 20000, deposit_online: true };
  const refund = (purpose: Refund['purpose'], amount_sen: number, status: Refund['status']) => ({ purpose, amount_sen, status });
  const deposit = (kind: DepositTransaction['kind'], amount_sen: number) => ({ kind, amount_sen });

  it('counts a succeeded rental refund, a pending deposit refund and a deduction against their own parts', () => {
    const left = refundable(booking, [refund('rental', 10000, 'succeeded'), refund('deposit', 5000, 'pending')], [deposit('collected', 20000), deposit('deduction', 3000)]);
    expect(left).toEqual({ rental: 14000, serviceFee: 1200, deposit: 12000 });
  });

  it('ignores a failed refund', () => {
    expect(refundable(booking, [refund('service_fee', 1200, 'failed')], []).serviceFee).toBe(1200);
  });

  it('offers no deposit refund when the deposit was taken at pickup', () => {
    expect(refundable({ ...booking, deposit_online: false }, [], [deposit('collected', 20000)]).deposit).toBe(0);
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
    expect(result).toEqual({ ok: true, duplicate: false, status: 'pending', byTransfer: true });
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
    expect(await issueRefund({ ...input, purpose: 'deposit' })).toEqual({ ok: true, duplicate: false, status: 'succeeded' });
    expect(state.stripeArgs).toMatchObject({ payment_intent: 'pi_1', amount: 20000, metadata: { refund_row_id: 'r1', purpose: 'deposit' } });
    expect(calls.find((c) => c.op === 'rpc' && c.table === 'record_deposit_refund')?.payload).toEqual({ p_refund_id: 'r1', p_actor: 'admin-1' });
    expect(templates()).toEqual(['refund_issued']);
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
