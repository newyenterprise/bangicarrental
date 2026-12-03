import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefundResult } from '@/lib/refunds';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const issueRefund = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/refunds', async (original) => ({ ...(await original<typeof import('@/lib/refunds')>()), issueRefund }));

const { depositLeft, releaseDueDeposits, scheduleDepositRelease } = await import('@/lib/deposit');

describe('depositLeft', () => {
  it('takes the deductions off the deposit', () => {
    expect(depositLeft(50000, 12000, 0, 0)).toBe(38000);
  });

  it('leaves nothing once a pending refund covers the rest', () => {
    expect(depositLeft(50000, 12000, 0, 38000)).toBe(0);
  });

  it('never goes below zero', () => {
    expect(depositLeft(50000, 30000, 15000, 38000)).toBe(0);
    expect(depositLeft(0, 0, 0, 0)).toBe(0);
  });
});

type Ledger = {
  refunds: { purpose: string; amount_sen: number; status: string }[];
  deposits: { kind: string; amount_sen: number; idempotency_key: string | null }[];
};
const booking = (id: string) => ({
  id,
  rental_total_sen: 70000,
  service_fee_sen: 3500,
  deposit_sen: 50000,
  deposit_online: true,
  deposit_status: 'collected',
});
const collected = (id: string) => ({ kind: 'collected', amount_sen: 50000, idempotency_key: `deposit-online:${id}` });

describe('releaseDueDeposits', () => {
  let ledgers: Record<string, Ledger>;
  let calls: FakeCall[];
  let settleResult: string;

  function setup(due: string[]) {
    const fake = fakeSupabase((call: FakeCall): FakeResult => {
      const id = call.filters.find(([kind, column]) => kind === 'eq' && (column === 'id' || column === 'booking_id'))?.[2] as string | undefined;
      if (call.table === 'bookings' && call.op === 'select') return { data: id ? booking(id) : due.map((d) => ({ id: d })) };
      if (call.table === 'refunds') return { data: ledgers[id!].refunds };
      if (call.table === 'deposit_transactions') return { data: ledgers[id!].deposits };
      if (call.op === 'rpc' && call.table === 'settle_used_deposit') return { data: settleResult };
      return {};
    });
    state.client = fake.client;
    calls = fake.calls;
  }
  const cleared = (id: string) =>
    calls.some((c) => c.table === 'bookings' && c.op === 'update' && hasFilter(c, 'eq', 'id', id) && (c.payload as Record<string, unknown>).deposit_release_at === null);

  beforeEach(() => {
    issueRefund.mockReset();
    audit.mockReset();
    settleResult = 'settled';
    ledgers = {};
  });

  it('asks only for online deposits that are held, not held back, and due', async () => {
    setup([]);
    expect(await releaseDueDeposits()).toBe(0);
    const query = calls[0];
    expect(query).toMatchObject({ table: 'bookings', op: 'select' });
    expect(hasFilter(query, 'eq', 'deposit_online', true)).toBe(true);
    expect(hasFilter(query, 'eq', 'deposit_status', 'collected')).toBe(true);
    expect(hasFilter(query, 'eq', 'deposit_hold', false)).toBe(true);
    expect(hasFilter(query, 'lte', 'deposit_release_at')).toBe(true);
  });

  it('refunds what is left of the deposit once per booking, then stops the timer', async () => {
    ledgers.b1 = { refunds: [], deposits: [collected('b1'), { kind: 'deduction', amount_sen: 12000, idempotency_key: 'd1' }] };
    issueRefund.mockResolvedValue({ ok: true, duplicate: false, status: 'succeeded' } satisfies RefundResult);
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund.mock.calls[0][0]).toMatchObject({ bookingId: 'b1', purpose: 'deposit', amountSen: 38000, idempotencyKey: 'deposit-release:b1', actor: null });
    expect(cleared('b1')).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'deposit.released', bookingId: 'b1', metadata: { outcome: 'card', amount_sen: 38000 } }));
  });

  it('carries on with the other bookings when one fails, and leaves the failed one to be retried', async () => {
    ledgers.b1 = { refunds: [], deposits: [collected('b1')] };
    ledgers.b2 = { refunds: [], deposits: [collected('b2')] };
    issueRefund.mockImplementation(async ({ bookingId }: { bookingId: string }) =>
      bookingId === 'b1' ? { ok: false, code: 'PROVIDER_FAILED' } : { ok: true, duplicate: false, status: 'pending', byTransfer: true },
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup(['b1', 'b2']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund).toHaveBeenCalledTimes(2);
    expect(cleared('b1')).toBe(false);
    expect(cleared('b2')).toBe(true);
    expect(error).toHaveBeenCalledWith('[deposit] release failed', 'b1', 'PROVIDER_FAILED');
    error.mockRestore();
  });

  it('counts a refund that failed earlier under the same key as a failure, not as done', async () => {
    ledgers.b1 = { refunds: [{ purpose: 'deposit', amount_sen: 50000, status: 'failed' }], deposits: [collected('b1')] };
    issueRefund.mockResolvedValue({ ok: true, duplicate: true, status: 'failed' } satisfies RefundResult);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(0);
    expect(cleared('b1')).toBe(false);
    error.mockRestore();
  });

  it('settles a deposit the deductions used up, without a refund', async () => {
    ledgers.b1 = { refunds: [], deposits: [collected('b1'), { kind: 'deduction', amount_sen: 50000, idempotency_key: 'd1' }] };
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(calls.find((c) => c.op === 'rpc' && c.table === 'settle_used_deposit')?.payload).toEqual({ p_booking_id: 'b1', p_actor: null });
    expect(cleared('b1')).toBe(true);
  });

  it('has nothing more to do when a pending refund already covers what is left', async () => {
    ledgers.b1 = { refunds: [{ purpose: 'deposit', amount_sen: 50000, status: 'pending' }], deposits: [collected('b1')] };
    settleResult = 'pending';
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(cleared('b1')).toBe(true);
  });
});

describe('scheduleDepositRelease', () => {
  let calls: FakeCall[];
  beforeEach(() => {
    audit.mockReset();
    const fake = fakeSupabase((call: FakeCall): FakeResult => {
      if (call.table === 'app_settings') return { data: { deposit_release_hours: 48 } };
      if (call.table === 'handovers') return { data: { problem_note: '  Dent on the rear door  ' } };
      if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: 'b1' }] };
      return {};
    });
    state.client = fake.client;
    calls = fake.calls;
  });
  const update = () => calls.find((c) => c.table === 'bookings' && c.op === 'update')!;

  it('sets the release time the setting gives, only on a held online deposit', async () => {
    const before = Date.now();
    await scheduleDepositRelease('b1', false);
    const at = Date.parse((update().payload as { deposit_release_at: string }).deposit_release_at);
    expect(at).toBeGreaterThanOrEqual(before + 48 * 3600_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 48 * 3600_000);
    expect(hasFilter(update(), 'eq', 'deposit_online', true)).toBe(true);
    expect(hasFilter(update(), 'eq', 'deposit_status', 'collected')).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'deposit.release_scheduled', bookingId: 'b1' }));
  });

  it('holds the deposit with the problem as the reason when the return had a problem', async () => {
    await scheduleDepositRelease('b1', true);
    expect(update().payload).toMatchObject({ deposit_hold: true, deposit_hold_reason: 'Dent on the rear door' });
    expect(update().payload).not.toHaveProperty('deposit_release_at');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'deposit.held', bookingId: 'b1' }));
  });
});
