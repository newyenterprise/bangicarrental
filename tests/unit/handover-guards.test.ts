import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => null }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));

const { confirmHandover, refuseHandover, saveHandoverReadings } = await import('@/lib/handover');

const BOOKING = '22222222-2222-4222-8222-222222222222';
const admin = { user: { id: 'admin-1', email: 'admin@example.test', role: 'admin' }, role: 'admin' } as const;
const booking = (over: Record<string, unknown> = {}) => ({
  id: BOOKING,
  host_id: 'host-1',
  vehicle_id: 'car-1',
  status: 'confirmed',
  payment_status: 'paid',
  rental_status: 'picked_up',
  handover_refused_at: null,
  ...over,
});

function setup(row: ReturnType<typeof booking>, answer: (call: FakeCall) => FakeResult | undefined) {
  const fake = fakeSupabase((call) => {
    const special = answer(call);
    if (special) return special;
    if (call.table === 'bookings' && call.op === 'select') return { data: row };
    return {};
  });
  state.client = fake.client;
  return fake;
}

const bookingUpdate = (calls: FakeCall[]) => calls.find((c) => c.table === 'bookings' && c.op === 'update');

beforeEach(() => vi.clearAllMocks());

describe('handover writes re-check that the booking is still confirmed', () => {
  it('moves the rental status only while the booking is confirmed', async () => {
    const fake = setup(booking(), (call) => {
      if (call.table === 'handovers' && call.op === 'select') return { data: [{ id: 'h-1', kind: 'return', completed_at: null, problem: false }] };
      if (call.table === 'handover_photos') return { count: 4 };
      if (call.table === 'handovers' && call.op === 'update') return { data: [{ id: 'h-1' }] };
      if (call.table === 'bookings' && call.op === 'update') return { data: [] };
      return undefined;
    });
    const result = await confirmHandover({ bookingId: BOOKING, kind: 'return' }, admin);
    const update = bookingUpdate(fake.calls);
    expect(update && hasFilter(update, 'eq', 'status', 'confirmed')).toBe(true);
    expect(update && hasFilter(update, 'eq', 'rental_status', 'picked_up')).toBe(true);
    // The booking changed meanwhile: the record is left unconfirmed.
    expect(result.error?.[1]).toMatch(/changed/);
    expect(fake.calls.filter((c) => c.table === 'handovers' && c.op === 'update').at(-1)?.payload).toEqual({ completed_at: null });
  });

  it('records a refusal only while the booking is confirmed, and says so when it no longer is', async () => {
    const fake = setup(booking({ rental_status: 'not_started' }), (call) => {
      if (call.table === 'handovers') return { data: [] };
      if (call.table === 'bookings' && call.op === 'update') return { data: [] };
      return undefined;
    });
    const result = await refuseHandover({ bookingId: BOOKING, note: 'Licence does not match' }, admin);
    const update = bookingUpdate(fake.calls);
    expect(update && hasFilter(update, 'eq', 'status', 'confirmed')).toBe(true);
    expect(update && hasFilter(update, 'eq', 'rental_status', 'not_started')).toBe(true);
    expect(result.error?.[1]).toMatch(/only be recorded before the car is picked up/);
  });

  it('still says a refusal was already recorded when someone else recorded it first', async () => {
    let reads = 0;
    setup(booking({ rental_status: 'not_started' }), (call) => {
      if (call.table === 'handovers') return { data: [] };
      if (call.table === 'bookings' && call.op === 'update') return { data: [] };
      if (call.table === 'bookings' && call.op === 'select' && reads++ > 0) return { data: { handover_refused_at: '2031-01-01T00:00:00Z' } };
      return undefined;
    });
    expect((await refuseHandover({ bookingId: BOOKING, note: 'Licence does not match' }, admin)).warn?.[1]).toMatch(/already recorded/);
  });
});

describe('the host earning on a confirmed return', () => {
  const returnAnswers = (earning: FakeResult) => (call: FakeCall): FakeResult | undefined => {
    if (call.table === 'handovers' && call.op === 'select') return { data: [{ id: 'h-1', kind: 'return', completed_at: null, problem: false, problem_note: '' }] };
    if (call.table === 'handover_photos') return { count: 4 };
    if (call.table === 'handovers' && call.op === 'update') return { data: [{ id: 'h-1' }] };
    if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: BOOKING }] };
    if (call.table === 'record_host_earning') return earning;
    return undefined;
  };

  it('records the earning once the return is confirmed', async () => {
    const fake = setup(booking(), returnAnswers({ data: 'recorded' }));
    const result = await confirmHandover({ bookingId: BOOKING, kind: 'return' }, admin);
    expect(result.ok?.[1]).toBe('Return confirmed.');
    expect(fake.calls.filter((c) => c.op === 'rpc' && c.table === 'record_host_earning').map((c) => c.payload)).toEqual([{ p_booking_id: BOOKING }]);
  });

  it('keeps the confirmed return when the earning fails, and audits the failure for the scheduled task to catch up', async () => {
    const { audit } = await import('@/lib/audit');
    const fake = setup(booking(), returnAnswers({ error: { code: 'XX000', message: 'boom' } }));
    const result = await confirmHandover({ bookingId: BOOKING, kind: 'return' }, admin);
    expect(result.ok?.[1]).toBe('Return confirmed.');
    // The return was not undone: no handover was set back to unconfirmed.
    expect(fake.calls.filter((c) => c.table === 'handovers' && c.op === 'update').map((c) => c.payload)).not.toContainEqual({ completed_at: null });
    expect(vi.mocked(audit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'host_earning.failed', bookingId: BOOKING, metadata: { code: 'XX000' } }));
  });
});

describe('host notes are kept where the renter cannot read them', () => {
  it('stores the reason a car could not be handed over in handover_notes, never on the booking', async () => {
    const fake = setup(booking({ rental_status: 'not_started' }), (call) => {
      if (call.table === 'handovers') return { data: [] };
      if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: BOOKING }] };
      return undefined;
    });
    const result = await refuseHandover({ bookingId: BOOKING, note: '  Licence does not match  ' }, admin);
    expect(result.ok?.[1]).toMatch(/^Recorded/);
    expect(bookingUpdate(fake.calls)?.payload).not.toHaveProperty('handover_refused_note');
    expect(fake.calls.filter((c) => c.table === 'handover_notes' && c.op === 'insert').map((c) => c.payload)).toEqual([
      { booking_id: BOOKING, kind: 'refused', note: 'Licence does not match', created_by: 'admin-1' },
    ]);
  });

  it('stores a return problem note in handover_notes, once for the same text, and never on the handover', async () => {
    let latest: string | null = null;
    const fake = setup(booking(), (call) => {
      if (call.table === 'handovers' && call.op === 'select') return { data: [{ id: 'h-1', kind: 'return', completed_at: null, problem: false }] };
      if (call.table === 'handovers' && call.op === 'update') return { data: [{ id: 'h-1' }] };
      if (call.table === 'handover_notes' && call.op === 'select') return { data: latest ? [{ kind: 'problem', note: latest }] : [] };
      if (call.table === 'handover_notes' && call.op === 'insert') latest = (call.payload as { note: string }).note;
      return undefined;
    });
    const input = { bookingId: BOOKING, kind: 'return' as const, mileageKm: 100, fuelEighths: 8, notes: '', problem: true, problemNote: ' Dent on the door ' };
    expect((await saveHandoverReadings(input, admin)).ok).toBeDefined();
    expect((await saveHandoverReadings(input, admin)).ok).toBeDefined();
    expect(fake.calls.filter((c) => c.table === 'handover_notes' && c.op === 'insert').map((c) => c.payload)).toEqual([
      { booking_id: BOOKING, kind: 'problem', note: 'Dent on the door', created_by: 'admin-1' },
    ]);
    for (const update of fake.calls.filter((c) => c.table === 'handovers' && c.op === 'update')) expect(update.payload).not.toHaveProperty('problem_note');
  });

  it('still holds the deposit when a problem is newly marked on a confirmed return and the note failed the first time', async () => {
    let problemFlag = false;
    let noteFails = true;
    let latest: string | null = null;
    const fake = setup(booking({ rental_status: 'returned', deposit_online: true }), (call) => {
      if (call.table === 'handovers' && call.op === 'select') {
        return { data: [{ id: 'h-1', kind: 'return', completed_at: '2031-01-05T02:00:00Z', problem: problemFlag }] };
      }
      if (call.table === 'handovers' && call.op === 'update') {
        problemFlag = (call.payload as { problem?: boolean }).problem === true;
        return { data: [{ id: 'h-1' }] };
      }
      if (call.table === 'handover_notes' && call.op === 'select') return { data: latest ? [{ kind: 'problem', note: latest }] : [] };
      if (call.table === 'handover_notes' && call.op === 'insert') {
        if (noteFails) return { error: { code: '57014' } };
        latest = (call.payload as { note: string }).note;
        return {};
      }
      return undefined;
    });
    const input = { bookingId: BOOKING, kind: 'return' as const, mileageKm: 100, fuelEighths: 8, notes: '', problem: true, problemNote: 'Dent on the door' };
    expect((await saveHandoverReadings(input, admin)).error).toBeDefined();
    // The note failed, so the handover was not flagged either.
    expect(problemFlag).toBe(false);
    expect(fake.calls.some((c) => c.table === 'handovers' && c.op === 'update')).toBe(false);

    noteFails = false;
    expect((await saveHandoverReadings(input, admin)).ok).toBeDefined();
    expect(problemFlag).toBe(true);
    // The retry holds the deposit: scheduleDepositRelease sets deposit_hold on the booking.
    const hold = fake.calls.find((c) => c.table === 'bookings' && c.op === 'update' && (c.payload as { deposit_hold?: boolean }).deposit_hold === true);
    expect(hold).toBeDefined();
  });

  it('tells the admin the latest problem note when the return is confirmed', async () => {
    const { enqueueEmail } = await import('@/lib/email/outbox');
    setup(booking(), (call) => {
      if (call.table === 'handovers' && call.op === 'select') return { data: [{ id: 'h-1', kind: 'return', completed_at: null, problem: true }] };
      if (call.table === 'handover_photos') return { count: 4 };
      if (call.table === 'handovers' && call.op === 'update') return { data: [{ id: 'h-1' }] };
      if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: BOOKING }] };
      if (call.table === 'handover_notes') return { data: [{ kind: 'problem', note: 'Second look: the bumper too' }, { kind: 'problem', note: 'Dent' }] };
      if (call.table === 'record_host_earning') return { data: 'recorded' };
      return undefined;
    });
    await confirmHandover({ bookingId: BOOKING, kind: 'return' }, admin);
    expect(vi.mocked(enqueueEmail)).toHaveBeenCalledWith(expect.objectContaining({ template: 'admin_return_problem', data: { note: 'Second look: the bumper too' } }));
  });
});
