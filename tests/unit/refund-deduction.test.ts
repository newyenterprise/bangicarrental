import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeCall, type FakeResult } from './fake-supabase';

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
vi.mock('@/lib/refunds', async (original) => ({ ...(await original<typeof import('@/lib/refunds')>()), issueRefund }));

const { deductRefundFromEarning, refundAdjustmentKey, refundDeductionSen } = await import('@/lib/host/ledger');
const { refundAction } = await import('@/app/admin/bookings/[id]/actions');

const BOOKING = '77777777-7777-4777-8777-777777777777';
const actor = { id: 'admin-1', email: 'admin@example.test', role: 'admin' } as const;

type Setup = { business?: boolean; rental_status?: string; commission_pct?: number | null; ledger?: Record<string, unknown>[]; recorded?: FakeResult };
function setup(over: Setup = {}) {
  const ledger = over.ledger ?? [{ amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: null }];
  const f = fakeSupabase((call: FakeCall): FakeResult => {
    if (call.table === 'bookings') return { data: { id: BOOKING, host_id: 'host-1', rental_status: over.rental_status ?? 'returned', commission_pct: over.commission_pct === undefined ? 10 : over.commission_pct } };
    if (call.table === 'hosts') return { data: { is_business: over.business ?? false } };
    if (call.table === 'host_ledger') return { data: ledger };
    if (call.table === 'record_host_ledger_entry') return over.recorded ?? { data: 'recorded' };
    return {};
  });
  state.client = f.client;
  return f;
}
const entry = (f: ReturnType<typeof setup>) => f.calls.find((c) => c.table === 'record_host_ledger_entry')?.payload as Record<string, unknown> | undefined;

beforeEach(() => vi.clearAllMocks());

describe('refundDeductionSen', () => {
  it('is the refund less the commission on it, to the nearest sen with a half sen up', () => {
    expect(refundDeductionSen(24000, 10)).toBe(21600);
    expect(refundDeductionSen(25, 10)).toBe(22); // commission 2.5 sen rounds up to 3
    expect(refundDeductionSen(3333, 7.5)).toBe(3083); // commission 249.975 sen rounds to 250
    expect(refundDeductionSen(5000, 0)).toBe(5000);
  });
});

describe('deductRefundFromEarning', () => {
  it('writes one negative adjustment, keyed on the refund, for the refund less its commission', async () => {
    const f = setup();
    expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toEqual({ status: 'recorded', amountSen: 9000, paidOut: false });
    expect(entry(f)).toEqual({
      p_host_id: 'host-1', p_booking_id: BOOKING, p_kind: 'adjustment', p_amount_sen: -9000,
      p_note: 'Bayaran balik sewa kepada penyewa (RM100) / Rental refunded to the renter (RM100)', p_idempotency_key: 'refund-adjust:r1', p_actor: 'admin-1',
    });
    expect(refundAdjustmentKey('r1')).toBe('refund-adjust:r1');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'host_ledger.refund_adjustment',
      metadata: { host_id: 'host-1', refund_id: 'r1', refund_sen: 10000, amount_sen: -9000, commission_pct: 10, earning_paid_out: false },
    }));
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/bank/i);
  });

  it('is never written twice for one refund', async () => {
    const f = setup({ ledger: [{ amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: null }, { amount_sen: -9000, idempotency_key: 'refund-adjust:r1', payout_id: null }] });
    expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toEqual({ status: 'duplicate', amountSen: 9000, paidOut: false });
    expect(entry(f)).toBeUndefined();
    expect(audit).not.toHaveBeenCalled();
  });

  it('says so when the earning was already paid out: the open entry comes off the next payout', async () => {
    setup({ ledger: [{ amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: 'payout-1' }] });
    expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toEqual({ status: 'recorded', amountSen: 9000, paidOut: true });
  });

  it('never takes off more than the earning, over all the refunds of the booking', async () => {
    const f = setup({ ledger: [{ amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: null }, { amount_sen: -20000, idempotency_key: 'refund-adjust:r0', payout_id: null }] });
    expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toMatchObject({ status: 'recorded', amountSen: 1600 });
    expect(entry(f)?.p_amount_sen).toBe(-1600);
    setup({ ledger: [{ amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: null }, { amount_sen: -21600, idempotency_key: 'refund-adjust:r0', payout_id: null }] });
    expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toEqual({ status: 'not_applicable', reason: 'nothing_left' });
  });

  it('does nothing for the business host, a booking not returned, or one whose earning was never recorded', async () => {
    const cases: [Setup, string][] = [
      [{ business: true }, 'business_host'],
      [{ rental_status: 'picked_up' }, 'not_returned'],
      [{ ledger: [] }, 'no_earning'],
    ];
    for (const [over, reason] of cases) {
      const f = setup(over);
      expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toEqual({ status: 'not_applicable', reason });
      expect(entry(f)).toBeUndefined();
    }
  });

  it('reports a failure to write', async () => {
    setup({ recorded: { error: { code: 'XX000', message: 'boom' } } });
    expect(await deductRefundFromEarning({ bookingId: BOOKING, refundId: 'r1', refundSen: 10000, actor })).toEqual({ status: 'failed' });
  });
});

describe('the admin refund form', () => {
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ booking_id: BOOKING, idempotency_key: '88888888-8888-4888-8888-888888888888', amount: '100', reason: 'Aircond rosak', ...fields })) f.set(k, v);
    return f;
  };

  it('takes a rental refund off the host\u2019s earning when the box is ticked, and says how much', async () => {
    const f = setup();
    issueRefund.mockResolvedValue({ ok: true, duplicate: false, status: 'succeeded', refundId: 'r1' });
    const result = await refundAction({}, form({ purpose: 'rental', deduct_from_host: 'on' }));
    expect(result.ok?.[1]).toBe('Refund of RM100 succeeded. RM90 taken off the host’s earning.');
    expect(entry(f)?.p_idempotency_key).toBe('refund-adjust:r1');
  });

  it('tells the admin when the earning was already paid out', async () => {
    setup({ ledger: [{ amount_sen: 21600, idempotency_key: `earning:${BOOKING}`, payout_id: 'payout-1' }] });
    issueRefund.mockResolvedValue({ ok: true, duplicate: false, status: 'pending', refundId: 'r1', byTransfer: true });
    const result = await refundAction({}, form({ purpose: 'rental', deduct_from_host: 'on' }));
    expect(result.ok?.[1]).toMatch(/already paid out to the host, so RM90 will be taken off the host’s next payout/);
  });

  it('leaves the earning alone when the box is unticked, for a deposit or service fee refund, and when the refund failed', async () => {
    for (const [fields, refund] of [
      [{ purpose: 'rental' }, { ok: true, duplicate: false, status: 'succeeded', refundId: 'r1' }],
      [{ purpose: 'deposit', deduct_from_host: 'on' }, { ok: true, duplicate: false, status: 'succeeded', refundId: 'r1' }],
      [{ purpose: 'service_fee', deduct_from_host: 'on' }, { ok: true, duplicate: false, status: 'succeeded', refundId: 'r1' }],
      [{ purpose: 'rental', deduct_from_host: 'on' }, { ok: false, code: 'PROVIDER_FAILED' }],
    ] as const) {
      const f = setup();
      issueRefund.mockResolvedValue(refund);
      await refundAction({}, form(fields));
      expect(entry(f), JSON.stringify(fields)).toBeUndefined();
    }
  });

  it('still refunds, and warns, when the earning cannot be reduced', async () => {
    setup({ recorded: { error: { code: 'XX000', message: 'boom' } } });
    issueRefund.mockResolvedValue({ ok: true, duplicate: false, status: 'succeeded', refundId: 'r1' });
    const result = await refundAction({}, form({ purpose: 'rental', deduct_from_host: 'on' }));
    expect(result.ok?.[1]).toBe('Refund of RM100 succeeded.');
    expect(result.warn?.[1]).toMatch(/could not be reduced/);
  });
});
