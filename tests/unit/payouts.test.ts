import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/lib/auth', () => ({ assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }) }));
vi.mock('@/lib/host/auth', () => ({ assertHost: async () => null }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/drivers', () => ({ ownerContact: async () => null }));

const { listPayable } = await import('@/lib/host/ledger');
const { recordPayoutAction } = await import('@/app/admin/payouts/actions');

const HOST = '66666666-6666-4666-8666-666666666666';
function fake(answer: (call: FakeCall) => FakeResult | undefined) {
  const f = fakeSupabase((call) => answer(call) ?? {});
  state.client = f.client;
  return f;
}

beforeEach(() => vi.clearAllMocks());

describe('listPayable', () => {
  it('reads what is payable from the database (its clock), never filtering on the web server\'s time', async () => {
    const entry = (id: string, host_id: string, amount_sen: number) => ({ id, host_id, booking_id: null, booking_reference: null, kind: 'adjustment', amount_sen, note: '', created_at: '2031-01-01T00:00:00Z' });
    const f = fake((call) => {
      if (call.table === 'payable_host_entries') return { data: [entry('e1', 'h1', 21600), entry('e2', 'h1', -1000), entry('e3', 'h2', 500), entry('e4', 'h3', -200)] };
      if (call.table === 'hosts') return { data: [{ id: 'h1', is_business: false }, { id: 'h2', is_business: false }] };
      return undefined;
    });
    const payable = await listPayable();
    expect(payable.map((p) => [p.host.id, p.balanceSen, p.entries, p.items.map((i) => i.id)])).toEqual([
      ['h1', 20600, 2, ['e1', 'e2']],
      ['h2', 500, 1, ['e3']],
    ]);
    expect(f.calls.filter((c) => c.table === 'host_ledger')).toEqual([]);
    expect(f.calls.find((c) => c.table === 'hosts')?.filters).toContainEqual(['in', 'id', ['h1', 'h2']]);
  });
});

describe('recordPayoutAction', () => {
  const form = () => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ host_id: HOST, reference: 'TRF-1', expected_sen: '36000' })) f.set(k, v);
    return f;
  };

  it('refreshes the page after an amount changed refusal, so the new amount shows without reloading', async () => {
    fake((call) => {
      if (call.table === 'hosts') return { data: { id: HOST, user_id: 'user-1', is_business: false, display_name: 'Aina', legal_name: 'Aina' } };
      if (call.table === 'record_host_payout') return { error: { message: 'AMOUNT_CHANGED' } };
      return undefined;
    });
    const result = await recordPayoutAction({}, form());
    expect(result.error?.[1]).toMatch(/The page now shows the new amount/);
    expect(revalidatePath).toHaveBeenCalledWith('/admin/payouts');
  });
});
