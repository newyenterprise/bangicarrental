import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, log: [] as string[], driver: null as Record<string, unknown> | null }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], set: () => {} }) }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/drivers', () => ({
  getOwnedDriver: async () => ({ user: { id: 'owner-1', email: 'aina@example.test', role: 'renter' }, driver: state.driver }),
  driverEditable: () => true,
  driverOnActiveRental: async () => false,
}));
vi.mock('@/lib/storage', async (original) => ({
  ...(await original<typeof import('@/lib/storage')>()),
  uploadPrivate: vi.fn(async () => {
    state.log.push('storage.upload');
  }),
  removeObjects: vi.fn(),
}));

const { claimBookings } = await import('@/lib/auth');
const { POST } = await import('@/app/api/uploads/document/route');

function fake(answer: (call: FakeCall) => FakeResult | undefined) {
  const f = fakeSupabase((call) => {
    state.log.push(`${call.table}.${call.op}`);
    return answer(call) ?? {};
  });
  state.client = f.client;
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.log = [];
});

describe('claimBookings', () => {
  const user = { id: 'user-1', email: 'aina@example.test', role: 'renter' as const };

  it('tries the main driver of each claimed booking, newest first, until one can be marked as the account\'s own', async () => {
    const f = fake((call) => {
      if (call.table === 'bookings') return { data: [{ id: 'b-old', created_at: '2031-01-01' }, { id: 'b-new', created_at: '2031-01-05' }] };
      if (call.table === 'booking_drivers') {
        return { data: [{ booking_id: 'b-new', driver_id: 'd-taken', is_primary: true }, { booking_id: 'b-old', driver_id: 'd-mine', is_primary: true }] };
      }
      if (call.table === 'drivers' && call.op === 'select') return { data: null };
      // The newest booking's main driver belongs to another account, so it is not marked.
      if (call.table === 'drivers' && call.op === 'update' && hasFilter(call, 'eq', 'id', 'd-taken')) return { data: [] };
      if (call.table === 'drivers' && call.op === 'update' && hasFilter(call, 'eq', 'id', 'd-mine')) return { data: [{ id: 'd-mine' }] };
      return undefined;
    });
    await claimBookings(user);
    const marks = f.calls.filter((c) => c.table === 'drivers' && c.op === 'update' && (c.payload as { is_self?: boolean }).is_self);
    expect(marks.map((c) => c.filters.find(([, column]) => column === 'id')?.[2])).toEqual(['d-taken', 'd-mine']);
  });

  it('stops at the first main driver that is marked', async () => {
    const f = fake((call) => {
      if (call.table === 'bookings') return { data: [{ id: 'b-old', created_at: '2031-01-01' }, { id: 'b-new', created_at: '2031-01-05' }] };
      if (call.table === 'booking_drivers') {
        return { data: [{ booking_id: 'b-new', driver_id: 'd-new', is_primary: true }, { booking_id: 'b-old', driver_id: 'd-old', is_primary: true }] };
      }
      if (call.table === 'drivers' && call.op === 'select') return { data: null };
      if (call.table === 'drivers' && call.op === 'update') return { data: [{ id: 'x' }] };
      return undefined;
    });
    await claimBookings(user);
    expect(f.calls.filter((c) => c.table === 'drivers' && c.op === 'update' && (c.payload as { is_self?: boolean }).is_self)).toHaveLength(1);
  });
});

describe('a driver document upload', () => {
  const upload = () => {
    const form = new FormData();
    form.set('kind', 'licence');
    form.set('driver_id', 'd1');
    form.set('file', new File([new TextEncoder().encode('%PDF-1.7\n%test\n')], 'licence.pdf', { type: 'application/pdf' }));
    return new Request('http://x.test/api/uploads/document', { method: 'POST', body: form });
  };

  it('withdraws an approval before the new file is stored', async () => {
    state.driver = { id: 'd1', owner_id: 'owner-1', status: 'approved' };
    fake((call) => {
      if (call.table === 'drivers' && call.op === 'update') return { data: [{ id: 'd1' }] };
      if (call.table === 'documents' && call.op === 'insert') return { data: { id: 'doc-1', kind: 'licence' } };
      return undefined;
    });
    expect((await POST(upload())).status).toBe(200);
    expect(state.log.indexOf('drivers.update')).toBeLessThan(state.log.indexOf('storage.upload'));
    expect(state.log.indexOf('storage.upload')).toBeLessThan(state.log.indexOf('documents.insert'));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'driver.approval_withdrawn', entityId: 'd1' }));
  });

  it('stores nothing when the approval cannot be withdrawn', async () => {
    state.driver = { id: 'd1', owner_id: 'owner-1', status: 'approved' };
    fake((call) => (call.table === 'drivers' && call.op === 'update' ? { error: { code: '57014' } } : undefined));
    expect((await POST(upload())).status).toBe(500);
    expect(state.log).not.toContain('storage.upload');
    expect(state.log).not.toContain('documents.insert');
  });
});
