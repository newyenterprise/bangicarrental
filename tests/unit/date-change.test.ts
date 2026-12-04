import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DATE_CHANGE_MESSAGE } from '@/lib/date-change-rules';
import { fakeSupabase, type FakeCall } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const findConflicts = vi.hoisted(() => vi.fn());
const ensureAgreementCurrent = vi.hoisted(() => vi.fn());
const enqueueEmail = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/admin/data', () => ({ findConflicts }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => ({ lead_time_hours: 12 }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { decideDateChange } = await import('@/lib/date-change');

const actor = { id: 'host-user', email: 'host@example.test', role: 'customer' } as never;
const booking = {
  id: 'b1', vehicle_id: 'v1', status: 'confirmed', rental_status: 'not_started', approval_status: 'not_required',
  starts_at: '2099-03-10T02:00:00Z', ends_at: '2099-03-11T02:00:00Z', customer_email: 'renter@example.test', locale: 'ms',
};
const vehicle = { id: 'v1', prep_buffer_minutes: 60, road_tax_expiry: '2099-12-31', insurance_expiry: '2099-12-31' };

type Row = { id: string; booking_id: string; kind: string; status: string; requested_starts_at: string; requested_ends_at: string; admin_response: string | null; decided_by: string | null; decided_at: string | null };
let request: Row;
let moves: number;
let duringMove: (() => Promise<void>) | null;
let calls: FakeCall[];

/** The database for one request: the update applies only while its filters still match, as the guarded update does. */
function world() {
  const fake = fakeSupabase(async (call) => {
    if (call.table === 'booking_requests' && call.op === 'select') return { data: { ...request } };
    if (call.table === 'booking_requests' && call.op === 'update') {
      const wanted = call.filters.find(([kind, column]) => kind === 'eq' && column === 'status')?.[2];
      if (request.status !== wanted) return { data: [] };
      Object.assign(request, call.payload);
      return { data: [{ id: request.id }] };
    }
    if (call.table === 'bookings') return { data: booking };
    if (call.table === 'vehicles') return { data: vehicle };
    if (call.table === 'move_booking') {
      moves += 1;
      await duringMove?.();
      return { data: true };
    }
    return {};
  });
  calls = fake.calls;
  state.client = fake.client;
}

const decide = (decision: 'approved' | 'declined', reason = '') => decideDateChange({ bookingId: 'b1', requestId: 'r1', decision, reason, actor, by: 'host' });

beforeEach(() => {
  vi.clearAllMocks();
  request = {
    id: 'r1', booking_id: 'b1', kind: 'date_change', status: 'pending',
    requested_starts_at: '2099-03-20T02:00:00Z', requested_ends_at: '2099-03-21T02:00:00Z', admin_response: null, decided_by: null, decided_at: null,
  };
  moves = 0;
  duringMove = null;
  findConflicts.mockResolvedValue([]);
  ensureAgreementCurrent.mockResolvedValue('unchanged');
  world();
});

describe('deciding a date change once', () => {
  it('claims the request before the booking moves, and then moves it once and tells the renter', async () => {
    const result = await decide('approved');
    expect(result.ok).toBeDefined();
    const order = calls.filter((c) => (c.table === 'booking_requests' && c.op === 'update') || c.table === 'move_booking').map((c) => (c.op === 'rpc' ? 'move' : String((c.payload as { status: string }).status)));
    expect(order).toEqual(['approved', 'move']);
    expect(moves).toBe(1);
    expect(request).toMatchObject({ status: 'approved', decided_by: 'host-user' });
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ template: 'request_outcome', data: expect.objectContaining({ status: 'approved' }) }));
    expect(ensureAgreementCurrent).toHaveBeenCalledTimes(1);
  });

  it('refuses a decline that arrives while an approval is moving the booking: the booking moves exactly once and the renter hears one answer', async () => {
    let declined: Awaited<ReturnType<typeof decide>> | null = null;
    duringMove = async () => {
      declined = await decide('declined', 'Kereta tidak boleh digunakan.');
    };
    const approved = await decide('approved');
    expect(approved.ok).toBeDefined();
    expect(declined).toEqual({ warn: ['Permintaan ini sudah diputuskan.', 'This request was already decided.'] });
    expect(moves).toBe(1);
    expect(request).toMatchObject({ status: 'approved', admin_response: null });
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(enqueueEmail).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'approved' }) }));
  });

  it('refuses an approval that arrives while a decline is being decided, and moves nothing', async () => {
    const declined = await decide('declined', 'Kereta tidak boleh digunakan.');
    expect(declined.ok).toBeDefined();
    // The request the second decider read was still pending when it started; it is declined by the time it claims it.
    request.status = 'declined';
    const approved = await decide('approved');
    expect(approved.warn).toBeDefined();
    expect(moves).toBe(0);
  });

  it('leaves the request pending when the car is busy, and moves and tells nobody', async () => {
    findConflicts.mockResolvedValue([{ id: 'c1' }]);
    const result = await decide('approved');
    expect(result).toEqual({ error: DATE_CHANGE_MESSAGE.conflict });
    expect(request).toMatchObject({ status: 'pending', admin_response: null, decided_by: null, decided_at: null });
    expect(moves).toBe(0);
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('leaves the request pending when the move fails, and when it throws', async () => {
    const failing = fakeSupabase(async (call) => {
      if (call.table === 'move_booking') return { error: { message: 'boom' } };
      if (call.table === 'booking_requests' && call.op === 'select') return { data: { ...request } };
      if (call.table === 'booking_requests' && call.op === 'update') {
        const wanted = call.filters.find(([kind, column]) => kind === 'eq' && column === 'status')?.[2];
        if (request.status !== wanted) return { data: [] };
        Object.assign(request, call.payload);
        return { data: [{ id: request.id }] };
      }
      return { data: call.table === 'bookings' ? booking : call.table === 'vehicles' ? vehicle : null };
    });
    state.client = failing.client;
    expect(await decide('approved')).toHaveProperty('error');
    expect(request).toMatchObject({ status: 'pending', decided_by: null, decided_at: null });
    expect(enqueueEmail).not.toHaveBeenCalled();

    findConflicts.mockRejectedValue(new Error('network'));
    await expect(decide('approved')).rejects.toThrow('network');
    expect(request).toMatchObject({ status: 'pending', decided_by: null, decided_at: null });
    // A host can still decline it afterwards.
    findConflicts.mockResolvedValue([]);
    expect((await decide('declined', 'Kereta tidak boleh digunakan.')).ok).toBeDefined();
    expect(request.status).toBe('declined');
  });
});
