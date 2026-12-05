import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeCall, type FakeResult } from './fake-supabase';

/**
 * A refund that never happens gives back what it took off the host's earning: when the admin cancels a refund waiting
 * for a bank transfer, and when a Stripe refund fails after it was pending. The database here keeps its rows in
 * memory, so the deduction, the cancellation, the reversal and a corrected refund play out in order.
 */
const state = vi.hoisted(() => ({ client: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
const issueRefund = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
  getSessionUser: async () => null,
}));
vi.mock('@/lib/host/auth', () => ({ assertHost: async () => null }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: vi.fn() }));
vi.mock('@/lib/refunds', async (original) => ({ ...(await original<typeof import('@/lib/refunds')>()), issueRefund }));

const { deductRefundFromEarning, reverseRefundDeduction } = await import('@/lib/host/ledger');
const { cancelRefundAction } = await import('@/app/admin/refunds/actions');
const { refundAction } = await import('@/app/admin/bookings/[id]/actions');
const { handleStripeEvent } = await import('@/lib/payments');

const BOOKING = '99999999-9999-4999-8999-999999999999';
const R1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const R2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const actor = { id: 'admin-1', email: 'admin@example.test', role: 'admin' } as const;

type Refund = { id: string; booking_id: string; purpose: string; amount_sen: number; status: string; failure_reason?: string | null; provider_refund_id?: string | null; reason?: string; created_at?: string };
type Entry = { host_id: string; booking_id: string; amount_sen: number; idempotency_key: string; payout_id: string | null };

let refunds: Map<string, Refund>;
let ledger: Entry[];
let failReversal = false;
let business = false;

const eq = (call: FakeCall, column: string) => call.filters.find(([kind, c]) => kind === 'eq' && c === column)?.[2];

function database() {
  const f = fakeSupabase((call: FakeCall): FakeResult => {
    if (call.table === 'refunds' && call.op === 'select' && eq(call, 'id') === undefined) {
      return { data: [...refunds.values()].filter((r) => r.booking_id === eq(call, 'booking_id') && r.purpose === eq(call, 'purpose')) };
    }
    if (call.table === 'refunds' && call.op === 'select') return { data: refunds.get(String(eq(call, 'id'))) ?? null };
    if (call.table === 'refunds' && call.op === 'update') {
      const row = refunds.get(String(eq(call, 'id')));
      if (row) Object.assign(row, call.payload);
      return { data: row ? [row] : [] };
    }
    if (call.table === 'bookings') return { data: { id: BOOKING, host_id: 'host-1', rental_status: 'returned', rental_total_sen: 24000, commission_pct: 10 } };
    if (call.table === 'hosts') return { data: { is_business: business } };
    if (call.table === 'host_ledger') {
      const key = eq(call, 'idempotency_key');
      if (key !== undefined) return { data: ledger.find((e) => e.idempotency_key === key) ?? null };
      return { data: ledger.filter((e) => e.booking_id === eq(call, 'booking_id')) };
    }
    if (call.table === 'record_host_ledger_entry') {
      const p = call.payload as { p_host_id: string; p_booking_id: string; p_amount_sen: number; p_idempotency_key: string };
      if (failReversal && p.p_idempotency_key.startsWith('refund-adjust-reversal:')) return { error: { code: 'XX000', message: 'boom' } };
      if (ledger.some((e) => e.idempotency_key === p.p_idempotency_key)) return { data: 'duplicate' };
      ledger.push({ host_id: p.p_host_id, booking_id: p.p_booking_id, amount_sen: p.p_amount_sen, idempotency_key: p.p_idempotency_key, payout_id: null });
      return { data: 'recorded' };
    }
    if (call.table === 'cancel_manual_refund') {
      const row = refunds.get((call.payload as { p_refund_id: string }).p_refund_id)!;
      if (row.status === 'failed') return { data: 'duplicate' };
      Object.assign(row, { status: 'failed', failure_reason: 'cancelled: wrong amount' });
      return { data: 'cancelled' };
    }
    if (call.table === 'payment_events') return { data: null };
    return {};
  });
  state.client = f.client;
  return f;
}

const refund = (id: string, amount_sen: number, purpose = 'rental', status = 'pending') => {
  // Made one second apart, in the order the test makes them.
  refunds.set(id, { id, booking_id: BOOKING, purpose, amount_sen, status, reason: 'Aircond rosak', created_at: new Date(Date.UTC(2031, 0, 1) + refunds.size * 1000).toISOString() });
};
const refundAdjustments = () => ledger.filter((e) => e.idempotency_key.startsWith('refund-adjust')).reduce((sum, e) => sum + e.amount_sen, 0);
const cancel = (id: string) => {
  const f = new FormData();
  f.set('refund_id', id);
  f.set('reason', 'Wrong amount');
  return cancelRefundAction({}, f);
};
const issue = (id: string, amountRM: string, fields: Record<string, string>) => {
  issueRefund.mockResolvedValueOnce({ ok: true, duplicate: false, status: 'pending', refundId: id, byTransfer: true });
  const f = new FormData();
  for (const [k, v] of Object.entries({ booking_id: BOOKING, idempotency_key: id, amount: amountRM, reason: 'Aircond rosak', ...fields })) f.set(k, v);
  return refundAction({}, f);
};

beforeEach(() => {
  vi.clearAllMocks();
  refunds = new Map();
  ledger = [{ host_id: 'host-1', booking_id: BOOKING, amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: null }];
  failReversal = false;
  business = false;
  database();
});

describe('a cancelled bank-transfer refund', () => {
  it('gives its deduction back, so a corrected refund takes off only its own share (RM100 cancelled, RM50 at 10%: RM45 in all)', async () => {
    refund(R1, 10000);
    await issue(R1, '100', { purpose: 'rental', deduct_from_host: 'on' });
    expect(refundAdjustments()).toBe(-9000);

    const cancelled = await cancel(R1);
    expect(cancelled.ok?.[1]).toBe('The refund is cancelled. It is no longer waiting for a bank transfer. RM90 given back to the host’s earning.');
    expect(ledger.find((e) => e.idempotency_key === `refund-adjust-reversal:${R1}`)?.amount_sen).toBe(9000);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'host_ledger.refund_adjustment_reversed', entityId: R1, metadata: { host_id: 'host-1', refund_id: R1, amount_sen: 9000 } }));

    refund(R2, 5000);
    await issue(R2, '50', { purpose: 'rental', deduct_from_host: 'on' });
    expect(refundAdjustments()).toBe(-4500);
  });

  it('counts the reversal in the cap, so a corrected refund is not refused when the first took the whole earning', async () => {
    ledger[0].amount_sen = 9000;
    refund(R1, 10000);
    expect(await deductRefundFromEarning({ refundId: R1, actor })).toMatchObject({ status: 'recorded', amountSen: 9000 });
    await cancel(R1);
    refund(R2, 5000);
    expect(await deductRefundFromEarning({ refundId: R2, actor })).toMatchObject({ status: 'recorded', amountSen: 4500 });
    expect(refundAdjustments()).toBe(-4500);
  });

  it('writes the reversal once, however often the cancellation is sent', async () => {
    refund(R1, 10000);
    await deductRefundFromEarning({ refundId: R1, actor });
    await cancel(R1);
    expect((await cancel(R1)).warn?.[1]).toBe('This refund was already cancelled. Nothing was changed.');
    expect(await reverseRefundDeduction({ refundId: R1, actor })).toEqual({ status: 'duplicate', amountSen: 9000 });
    expect(ledger.filter((e) => e.idempotency_key === `refund-adjust-reversal:${R1}`)).toHaveLength(1);
    expect(refundAdjustments()).toBe(0);
  });

  it('gives nothing back when nothing was taken off: box unticked, a deposit refund, the business host', async () => {
    const cases: [Record<string, string>, string, boolean][] = [
      [{ purpose: 'rental' }, 'rental', false],
      [{ purpose: 'deposit', deduct_from_host: 'on' }, 'deposit', false],
      [{ purpose: 'rental', deduct_from_host: 'on' }, 'rental', true],
    ];
    for (const [fields, purpose, isBusiness] of cases) {
      refunds = new Map();
      ledger = [{ host_id: 'host-1', booking_id: BOOKING, amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: null }];
      business = isBusiness;
      const f = database();
      refund(R1, 10000, purpose);
      await issue(R1, '100', fields);
      const result = await cancel(R1);
      expect(result.ok?.[1], JSON.stringify(fields)).toBe('The refund is cancelled. It is no longer waiting for a bank transfer.');
      expect(f.calls.filter((c) => c.table === 'record_host_ledger_entry'), JSON.stringify(fields)).toEqual([]);
      expect(ledger).toHaveLength(1);
    }
  });

  it('stays cancelled, and tells the admin to record it by hand, when the reversal cannot be written', async () => {
    refund(R1, 10000);
    await deductRefundFromEarning({ refundId: R1, actor });
    failReversal = true;
    const result = await cancel(R1);
    expect(result.ok?.[1]).toBe('The refund is cancelled. It is no longer waiting for a bank transfer.');
    expect(result.warn?.[1]).toMatch(/could not be given back\. Record an adjustment on Host payouts/);
    expect(refunds.get(R1)?.status).toBe('failed');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'host_ledger.refund_reversal_failed', entityId: R1 }));
  });
});

describe('a Stripe refund that fails after it was pending', () => {
  const event = (id: string, type: string) => ({
    id,
    type,
    data: { object: { id: 're_1', status: 'failed', amount: 10000, metadata: { refund_row_id: R1 }, failure_reason: 'expired_or_canceled_card' } },
  });

  it('gives the deduction back once, even when Stripe sends more than one event for it', async () => {
    refund(R1, 10000);
    await deductRefundFromEarning({ refundId: R1, actor });
    await handleStripeEvent(event('evt_1', 'refund.updated') as never);
    await handleStripeEvent(event('evt_2', 'refund.failed') as never);
    expect(refunds.get(R1)?.status).toBe('failed');
    expect(ledger.filter((e) => e.idempotency_key === `refund-adjust-reversal:${R1}`).map((e) => e.amount_sen)).toEqual([9000]);
    expect(refundAdjustments()).toBe(0);
  });

  it('keeps the failed status and throws for Stripe to deliver it again when the reversal cannot be written', async () => {
    refund(R1, 10000);
    await deductRefundFromEarning({ refundId: R1, actor });
    failReversal = true;
    await expect(handleStripeEvent(event('evt_3', 'refund.updated') as never)).rejects.toThrow(/deduction not given back/);
    expect(refunds.get(R1)?.status).toBe('failed');
    failReversal = false;
    await handleStripeEvent(event('evt_3', 'refund.updated') as never);
    expect(refundAdjustments()).toBe(0);
  });
});

describe('deductRefundFromEarning', () => {
  it('reads the refund’s booking, purpose and amount from its row, never from the caller', async () => {
    refund(R1, 10000, 'deposit');
    expect(await deductRefundFromEarning({ refundId: R1, actor })).toEqual({ status: 'not_applicable', reason: 'not_rental' });
    refund(R2, 10000, 'rental', 'failed');
    expect(await deductRefundFromEarning({ refundId: R2, actor })).toEqual({ status: 'not_applicable', reason: 'refund_failed' });
    expect(ledger).toHaveLength(1);
  });
});
