import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => null }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/settings', () => ({
  getSettings: async () => ({ email_from: 'Bangi <noreply@example.test>', email_reply_to: '', contact_email: '', admin_alert_email: 'ops@example.test' }),
}));

const { processOutbox } = await import('@/lib/email/outbox');
const { purgeExpiredDocuments } = await import('@/lib/retention');

function answerWith(answer: (call: FakeCall) => FakeResult | undefined) {
  const fake = fakeSupabase((call) => answer(call) ?? {});
  state.client = fake.client;
  return fake;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.EMAIL_DELIVERY = 'log';
});

describe('processOutbox: the host of a booking', () => {
  const row = { id: 'mail-1', to_email: 'host', locale: 'ms', template: 'host_booking_paid', data: {}, booking_id: 'booking-1', attempts: 1 };
  const outboxUpdate = (calls: FakeCall[]) => calls.find((c) => c.table === 'email_outbox' && c.op === 'update')?.payload as { status: string } | undefined;

  function run(hosts: FakeResult, bookings: FakeResult = { data: { id: 'booking-1', host_id: 'host-1', model_id: 'model-1' } }) {
    return answerWith((call) => {
      if (call.op === 'rpc') return { data: [row] };
      if (call.table === 'bookings') return bookings;
      if (call.table === 'hosts') return hosts;
      return undefined;
    });
  }

  it('retries the email when the host cannot be read', async () => {
    const fake = run({ error: { message: 'connection reset' } });
    expect(await processOutbox()).toEqual({ sent: 0, failed: 0, waiting: 1 });
    expect(outboxUpdate(fake.calls)?.status).toBe('pending');
  });

  it('retries the email when the booking cannot be read', async () => {
    const fake = run({ data: { user_id: null } }, { error: { message: 'connection reset' } });
    expect(await processOutbox()).toEqual({ sent: 0, failed: 0, waiting: 1 });
    expect(outboxUpdate(fake.calls)?.status).toBe('pending');
  });

  it("reads the booked car's registration number for the host's email, and retries when it cannot", async () => {
    const sent = answerWith((call) => {
      if (call.op === 'rpc') return { data: [row] };
      if (call.table === 'bookings') {
        return {
          data: {
            id: 'booking-1', reference: 'BCR-TEST01', host_id: 'host-1', model_id: 'model-1', vehicle_id: 'car-1', customer_name: 'Aina',
            starts_at: '2031-01-05T02:00:00Z', ends_at: '2031-01-06T02:00:00Z',
          },
        };
      }
      if (call.table === 'hosts') return { data: { user_id: null } };
      if (call.table === 'vehicles') return { data: { registration_no: 'WXY 1234' } };
      return undefined;
    });
    expect(await processOutbox()).toEqual({ sent: 1, failed: 0, waiting: 0 });
    const read = sent.calls.find((c) => c.table === 'vehicles');
    expect(read && hasFilter(read, 'eq', 'id', 'car-1')).toBe(true);

    const failing = answerWith((call) => {
      if (call.op === 'rpc') return { data: [row] };
      if (call.table === 'bookings') return { data: { id: 'booking-1', host_id: 'host-1', model_id: 'model-1', vehicle_id: 'car-1' } };
      if (call.table === 'hosts') return { data: { user_id: null } };
      if (call.table === 'vehicles') return { error: { message: 'connection reset' } };
      return undefined;
    });
    expect(await processOutbox()).toEqual({ sent: 0, failed: 0, waiting: 1 });
    expect(outboxUpdate(failing.calls)?.status).toBe('pending');
  });

  it('gives up only when the host is really gone', async () => {
    const fake = run({ data: null });
    expect(await processOutbox()).toEqual({ sent: 0, failed: 1, waiting: 0 });
    expect(outboxUpdate(fake.calls)?.status).toBe('failed');
  });
});

describe('purgeExpiredDocuments: a failed read never deletes', () => {
  const longAgo = '2020-01-01T00:00:00Z';

  function run(fail: (call: FakeCall) => boolean) {
    return answerWith((call) => {
      if (fail(call)) return { error: { message: 'connection reset' } };
      if (call.table === 'app_settings') return { data: { document_retention_days: 30 } };
      if (call.table === 'documents' && call.op === 'select') return { data: [{ driver_id: 'd1', created_at: longAgo }] };
      if (call.table === 'drivers' && call.op === 'select' && hasFilter(call, 'in', 'owner_id')) return { data: [{ id: 'd1', owner_id: 'u1' }] };
      if (call.table === 'drivers' && call.op === 'select') return { data: [{ id: 'd1', owner_id: 'u1', licence_expiry: '2099-01-01' }] };
      if (call.table === 'booking_drivers') return { data: [{ driver_id: 'd1', bookings: { ends_at: longAgo, rental_status: 'returned' } }] };
      return undefined;
    });
  }
  const deletes = (calls: FakeCall[]) => calls.filter((c) => c.op === 'update' && (c.table === 'documents' || c.table === 'drivers'));

  it('deletes documents whose time has passed when every read succeeds', async () => {
    const fake = run(() => false);
    expect(await purgeExpiredDocuments()).toEqual({ drivers: 1, documents: 1 });
    expect(deletes(fake.calls)).toHaveLength(2);
  });

  it.each([
    ['the retention setting', (c: FakeCall) => c.table === 'app_settings'],
    ['the documents', (c: FakeCall) => c.table === 'documents' && c.op === 'select'],
    ['the drivers', (c: FakeCall) => c.table === 'drivers' && c.op === 'select' && hasFilter(c, 'in', 'id')],
    ['the other drivers of the account', (c: FakeCall) => c.table === 'drivers' && c.op === 'select' && hasFilter(c, 'in', 'owner_id')],
    ['the booking links', (c: FakeCall) => c.table === 'booking_drivers'],
  ])('stops without deleting when %s cannot be read', async (_what, fail) => {
    const fake = run(fail);
    await expect(purgeExpiredDocuments()).rejects.toThrow();
    expect(deletes(fake.calls)).toEqual([]);
  });

  it('times documents from their newest upload', async () => {
    const fake = answerWith((call) => {
      if (call.table === 'app_settings') return { data: { document_retention_days: 30 } };
      if (call.table === 'documents' && call.op === 'select') return { data: [{ driver_id: 'd1', created_at: longAgo }, { driver_id: 'd1', created_at: new Date().toISOString() }] };
      if (call.table === 'drivers' && call.op === 'select' && hasFilter(call, 'in', 'owner_id')) return { data: [{ id: 'd1', owner_id: 'u1' }] };
      if (call.table === 'drivers' && call.op === 'select') return { data: [{ id: 'd1', owner_id: 'u1', licence_expiry: '2099-01-01' }] };
      if (call.table === 'booking_drivers') return { data: [] };
      return undefined;
    });
    expect(await purgeExpiredDocuments()).toEqual({ drivers: 0, documents: 0 });
    expect(deletes(fake.calls)).toEqual([]);
  });
});
