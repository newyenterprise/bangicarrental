import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefundResult } from '@/lib/refunds';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const issueRefund = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
const enqueueEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('@/lib/refunds', async (original) => ({ ...(await original<typeof import('@/lib/refunds')>()), issueRefund }));

const { RELEASE_FAILED_REASON, awardDeduction, depositLeft, releaseDueDeposits, releaseKey, scheduleDepositRelease, scheduleMissedReleases } = await import('@/lib/deposit');

describe('releaseKey after a refund the admin cancelled', () => {
  it('gives a fresh key once the queued release refund was cancelled (cancel_manual_refund marks it failed)', () => {
    const cancelled = { status: 'failed', idempotency_key: 'deposit-release:b1' } as const;
    expect(releaseKey('b1', [])).toBe('deposit-release:b1');
    expect(releaseKey('b1', [cancelled])).toBe('deposit-release:b1:1');
    expect(releaseKey('b1', [cancelled, { status: 'failed', idempotency_key: 'deposit-release:b1:1' }])).toBe('deposit-release:b1:2');
    // A deposit refund the admin made with the Refund form, then cancelled, does not use up a release key.
    expect(releaseKey('b1', [{ status: 'failed', idempotency_key: 'form-key-1' }])).toBe('deposit-release:b1');
  });
});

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
  refunds: { purpose: string; amount_sen: number; status: string; idempotency_key: string }[];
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
  // A small stand-in for the bookings table: what the scheduled task lists and what it changes.
  type Row = { deposit_hold: boolean; deposit_release_at: string | null };
  let rows: Record<string, Row>;
  let ledgers: Record<string, Ledger>;
  let calls: FakeCall[];
  let settleResult: string;
  let readFails: boolean;
  // Holds a booking between the list query and its own read, as an admin might.
  let holdOnRead: string | null;

  function setup(due: string[]) {
    for (const id of due) {
      rows[id] = { deposit_hold: false, deposit_release_at: new Date(Date.now() - 60_000).toISOString() };
      ledgers[id] ??= { refunds: [], deposits: [collected(id)] };
    }
    const fake = fakeSupabase((call: FakeCall): FakeResult => {
      const id = call.filters.find(([kind, column]) => kind === 'eq' && (column === 'id' || column === 'booking_id'))?.[2] as string | undefined;
      if (call.table === 'bookings' && call.op === 'select' && !id) {
        // deposit_hold = false and deposit_release_at <= now, oldest first, 20 at a time
        const listed = Object.entries(rows).filter(([, r]) => !r.deposit_hold && r.deposit_release_at !== null);
        return { data: listed.slice(0, 20).map(([rowId]) => ({ id: rowId })) };
      }
      if (call.table === 'bookings' && call.op === 'select') {
        if (holdOnRead === id) rows[id!].deposit_hold = true;
        return readFails ? { error: { code: '08006' } } : { data: { ...booking(id!), deposit_hold: rows[id!].deposit_hold } };
      }
      if (call.table === 'bookings' && call.op === 'update') {
        Object.assign(rows[id!], call.payload);
        return { data: [{ id }] };
      }
      if (call.table === 'refunds') return { data: ledgers[id!].refunds };
      if (call.table === 'deposit_transactions') return { data: ledgers[id!].deposits };
      if (call.op === 'rpc' && call.table === 'settle_used_deposit') return { data: settleResult };
      return {};
    });
    state.client = fake.client;
    calls = fake.calls;
  }
  const cleared = (id: string) => rows[id].deposit_release_at === null;
  const refundFails: RefundResult = { ok: true, duplicate: false, status: 'failed' };

  beforeEach(() => {
    issueRefund.mockReset();
    audit.mockReset();
    enqueueEmail.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    settleResult = 'settled';
    readFails = false;
    holdOnRead = null;
    rows = {};
    ledgers = {};
  });
  afterEach(() => vi.restoreAllMocks());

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

  it('carries on with the other bookings when one fails', async () => {
    issueRefund.mockImplementation(async ({ bookingId }: { bookingId: string }) =>
      bookingId === 'b1' ? refundFails : { ok: true, duplicate: false, status: 'pending', byTransfer: true },
    );
    setup(['b1', 'b2']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund).toHaveBeenCalledTimes(2);
    expect(cleared('b2')).toBe(true);
    expect(console.error).toHaveBeenCalledWith('[deposit] release failed', 'b1', 'PROVIDER_FAILED');
  });

  it('holds a deposit whose refund failed for good, with a system reason and an audit entry, and does not list it again', async () => {
    issueRefund.mockResolvedValue(refundFails);
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(0);
    expect(rows.b1).toMatchObject({ deposit_hold: true });
    // The reason is for the admin only: it goes into the audit entry, never onto the booking the renter reads.
    expect(rows.b1).not.toHaveProperty('deposit_hold_reason');
    expect(RELEASE_FAILED_REASON).toBe('Bayaran balik automatik gagal / Automatic refund failed');
    expect(audit).toHaveBeenCalledWith({
      action: 'deposit.release_failed',
      bookingId: 'b1',
      entityType: 'booking',
      entityId: 'b1',
      metadata: { code: 'PROVIDER_FAILED', reason: RELEASE_FAILED_REASON },
    });

    // The admin is told once, with the booking and the error code (no bank details).
    expect(enqueueEmail).toHaveBeenCalledWith({
      dedupeKey: 'deposit_release_failed:b1',
      to: 'admin',
      locale: 'ms',
      template: 'admin_deposit_release_failed',
      bookingId: 'b1',
      data: { code: 'PROVIDER_FAILED' },
    });

    issueRefund.mockClear();
    expect(await releaseDueDeposits()).toBe(0);
    expect(issueRefund).not.toHaveBeenCalled();
  });

  it('holds a deposit the database refuses to refund, as for a failed refund', async () => {
    issueRefund.mockResolvedValue({ ok: false, code: 'EXCEEDS_PAID' } satisfies RefundResult);
    setup(['b1']);
    await releaseDueDeposits();
    expect(rows.b1.deposit_hold).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'deposit.release_failed', metadata: { code: 'EXCEEDS_PAID', reason: RELEASE_FAILED_REASON } }));
  });

  it('does not let twenty failing deposits keep a healthy one waiting: it is returned on the second run', async () => {
    const stuck = Array.from({ length: 20 }, (_, n) => `stuck${n}`);
    issueRefund.mockImplementation(async ({ bookingId }: { bookingId: string }) =>
      bookingId === 'healthy' ? { ok: true, duplicate: false, status: 'succeeded' } : refundFails,
    );
    setup([...stuck, 'healthy']); // the healthy one is the newest, 21st in line
    expect(await releaseDueDeposits()).toBe(0);
    expect(stuck.every((id) => rows[id].deposit_hold)).toBe(true);
    expect(await releaseDueDeposits()).toBe(1);
    expect(cleared('healthy')).toBe(true);
    expect(issueRefund.mock.calls.filter(([arg]) => (arg as { bookingId: string }).bookingId !== 'healthy')).toHaveLength(20);
  });

  it('makes the next attempt after a failed release refund under a new key ending in :1', async () => {
    ledgers.b1 = {
      refunds: [{ purpose: 'deposit', amount_sen: 50000, status: 'failed', idempotency_key: 'deposit-release:b1' }],
      deposits: [collected('b1')],
    };
    issueRefund.mockResolvedValue({ ok: true, duplicate: false, status: 'pending', byTransfer: true } satisfies RefundResult);
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund.mock.calls[0][0]).toMatchObject({ idempotencyKey: 'deposit-release:b1:1', amountSen: 50000 });
  });

  it('skips a deposit held back after the list was read, keeping its timer', async () => {
    setup(['b1']);
    holdOnRead = 'b1';
    expect(await releaseDueDeposits()).toBe(0);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(cleared('b1')).toBe(false);
    expect(audit).not.toHaveBeenCalled();
  });

  it('keeps the timer and sets no hold after a failure that may pass next time', async () => {
    setup(['b1', 'b2']);
    readFails = true;
    expect(await releaseDueDeposits()).toBe(0);
    readFails = false;
    issueRefund.mockResolvedValue({ ok: false, code: 'FAILED' } satisfies RefundResult); // no code: a connection error
    expect(await releaseDueDeposits()).toBe(0);
    for (const id of ['b1', 'b2']) expect(rows[id]).toMatchObject({ deposit_hold: false, deposit_release_at: expect.any(String) });
    expect(audit).not.toHaveBeenCalled();
    expect(enqueueEmail).not.toHaveBeenCalled();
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
    ledgers.b1 = { refunds: [{ purpose: 'deposit', amount_sen: 50000, status: 'pending', idempotency_key: 'deposit-release:b1' }], deposits: [collected('b1')] };
    settleResult = 'pending';
    setup(['b1']);
    expect(await releaseDueDeposits()).toBe(1);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(cleared('b1')).toBe(true);
  });
});

describe('scheduleMissedReleases', () => {
  it('asks the database to give up to 20 forgotten deposits a release time, and says how many it did', async () => {
    const fake = fakeSupabase((call: FakeCall): FakeResult => (call.table === 'schedule_missed_deposit_releases' ? { data: 3 } : {}));
    state.client = fake.client;
    expect(await scheduleMissedReleases()).toBe(3);
    expect(fake.calls).toEqual([{ table: 'schedule_missed_deposit_releases', op: 'rpc', payload: { p_limit: 20 }, filters: [] }]);
  });

  it('fails loudly, for the scheduled task to log, when the database refuses', async () => {
    state.client = fakeSupabase(() => ({ error: { code: '42883' } })).client;
    await expect(scheduleMissedReleases()).rejects.toThrow('missed deposit releases not scheduled: 42883');
  });
});

describe('scheduleDepositRelease', () => {
  let calls: FakeCall[];
  beforeEach(() => {
    audit.mockReset();
    const fake = fakeSupabase((call: FakeCall): FakeResult => {
      if (call.table === 'app_settings') return { data: { deposit_release_hours: 48 } };
      // The latest problem note first, as readHandoverNotes orders them; never read from the handover the renter sees.
      if (call.table === 'handover_notes') return { data: [{ kind: 'problem', note: '  Dent on the rear door  ' }, { kind: 'problem', note: 'Older note' }] };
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
    expect(update().payload).toMatchObject({ deposit_hold: true });
    expect(update().payload).not.toHaveProperty('deposit_release_at');
    // The problem note is the hold's reason: in the audit entry only, never on the booking the renter reads.
    expect(update().payload).not.toHaveProperty('deposit_hold_reason');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'deposit.held', bookingId: 'b1', metadata: { by: 'return_problem', reason: 'Dent on the rear door' } }));
    expect(calls.some((c) => c.table === 'handovers')).toBe(false);
  });
});

describe('awardDeduction', () => {
  const actor = { id: 'admin-1', email: 'admin@example.test', role: 'admin' } as const;
  const input = (over: Partial<Parameters<typeof awardDeduction>[0]> = {}) => ({
    bookingId: 'b1', depositTransactionId: 'd1', amountSen: 12000, note: 'Scratch repaired', actor, ...over,
  });
  let calls: FakeCall[];
  function setup(rows: { deduction?: unknown; host?: unknown; rpc?: FakeResult }) {
    const fake = fakeSupabase((call: FakeCall): FakeResult => {
      if (call.table === 'deposit_transactions') return { data: rows.deduction ?? null };
      if (call.table === 'bookings') return { data: { host_id: 'host-1' } };
      if (call.table === 'hosts') return { data: rows.host ?? { is_business: false } };
      if (call.table === 'record_host_ledger_entry') return rows.rpc ?? { data: 'recorded' };
      return {};
    });
    state.client = fake.client;
    calls = fake.calls;
  }
  const deduction = { id: 'd1', kind: 'deduction', amount_sen: 12000 };
  beforeEach(() => audit.mockClear());

  it('passes the deduction on to the host once, keyed by the deduction', async () => {
    setup({ deduction });
    expect(await awardDeduction(input())).toEqual({ ok: true, duplicate: false, amountSen: 12000 });
    const rpc = calls.find((c) => c.op === 'rpc');
    expect(rpc?.payload).toMatchObject({ p_host_id: 'host-1', p_booking_id: 'b1', p_kind: 'deposit_award', p_amount_sen: 12000, p_idempotency_key: 'award:d1', p_actor: 'admin-1' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'host_ledger.deposit_award', metadata: { host_id: 'host-1', amount_sen: 12000, deduction_sen: 12000 } }));
  });

  it('says so when the deduction was already passed on, and audits nothing more', async () => {
    setup({ deduction, rpc: { data: 'duplicate' } });
    expect(await awardDeduction(input())).toEqual({ ok: true, duplicate: true, amountSen: 12000 });
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses more than the deduction, a deposit entry that is not a deduction, and the business host', async () => {
    setup({ deduction });
    expect(await awardDeduction(input({ amountSen: 12001 }))).toEqual({ ok: false, code: 'EXCEEDS_DEDUCTION' });
    setup({ deduction: { ...deduction, kind: 'returned' } });
    expect(await awardDeduction(input())).toEqual({ ok: false, code: 'NOT_DEDUCTION' });
    setup({ deduction, host: { is_business: true } });
    expect(await awardDeduction(input())).toEqual({ ok: false, code: 'BUSINESS_HOST' });
    setup({});
    expect(await awardDeduction(input())).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await awardDeduction(input({ note: '  ' }))).toEqual({ ok: false, code: 'NOTE_REQUIRED' });
    expect(await awardDeduction(input({ amountSen: 0 }))).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(calls.some((c) => c.op === 'rpc')).toBe(false);
  });
});
