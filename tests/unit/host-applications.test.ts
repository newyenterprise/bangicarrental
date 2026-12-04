import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, settings: { host_postcodes: ['43650'], host_terms_version: 2 } as Record<string, unknown> }));
const removeObjects = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client, createUserClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
  getSessionUser: async () => ({ id: 'user-1', email: 'aina@example.test', role: 'renter' }),
}));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/drivers', () => ({ ownerContact: async () => null }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => state.settings }));
vi.mock('@/lib/host/auth', () => ({
  assertHost: async () => ({
    user: { id: 'user-1', email: 'aina@example.test', role: 'renter' },
    host: { id: 'host-1', status: 'approved', display_name: 'Aina', phone: '0123456789', bank_name: 'Maybank', bank_account_name: 'Aina', bank_account_no: '12345678' },
  }),
}));
vi.mock('@/lib/storage', async (original) => ({
  ...(await original<typeof import('@/lib/storage')>()),
  uploadPrivate: vi.fn(),
  removeObjects,
}));

const { POST } = await import('@/app/api/host/documents/route');
const { saveHostDetailsAction } = await import('@/app/host/settings/actions');
const { applyAsHostAction } = await import('@/app/host/apply/actions');
const { decideHostAction } = await import('@/app/admin/hosts/actions');
const { acceptedTerms } = await import('@/lib/host/applications');

const HOST = '44444444-4444-4444-8444-444444444444';
const applicant = { id: HOST, user_id: 'user-1', is_business: false, status: 'applied', terms_accepted_at: null, terms_version: null };

function fake(answer: (call: FakeCall) => FakeResult | undefined) {
  const f = fakeSupabase((call) => answer(call) ?? {});
  state.client = f.client;
  return f;
}
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
// The smallest PDF the signature check accepts.
const upload = (kind = 'mykad') => {
  const f = new FormData();
  f.set('kind', kind);
  f.set('file', new File([new TextEncoder().encode('%PDF-1.7\n%test\n')], 'mykad.pdf', { type: 'application/pdf' }));
  return new Request('http://x.test/api/host/documents', { method: 'POST', body: f });
};

beforeEach(() => {
  vi.clearAllMocks();
  state.settings = { host_postcodes: ['43650'], host_terms_version: 2 };
});

describe('an application paper upload', () => {
  it('moves the application\'s updated_at forward before the new paper row is stored', async () => {
    const f = fake((call) => {
      if (call.table === 'hosts' && call.op === 'select') return { data: applicant };
      if (call.table === 'hosts' && call.op === 'update') return { data: [{ id: HOST }] };
      if (call.table === 'host_documents' && call.op === 'insert') return { data: { id: 'doc-new', kind: 'mykad' } };
      return undefined;
    });
    const response = await POST(upload());
    expect(response.status).toBe(200);
    const order = f.calls.filter((c) => c.op !== 'select').map((c) => `${c.table}.${c.op}`);
    expect(order.indexOf('hosts.update')).toBeLessThan(order.indexOf('host_documents.insert'));
    const touch = f.calls.find((c) => c.table === 'hosts' && c.op === 'update')!;
    expect(hasFilter(touch, 'in', 'status')).toBe(true);
  });

  it('stores nothing when the application was decided meanwhile', async () => {
    const f = fake((call) => {
      if (call.table === 'hosts' && call.op === 'select') return { data: applicant };
      if (call.table === 'hosts' && call.op === 'update') return { data: [] };
      return undefined;
    });
    expect((await POST(upload())).status).toBe(409);
    expect(f.calls.some((c) => c.table === 'host_documents' && c.op === 'insert')).toBe(false);
    expect(removeObjects).toHaveBeenCalledTimes(1);
  });

  it('takes the new paper back when the previous one could not be superseded', async () => {
    const f = fake((call) => {
      if (call.table === 'hosts' && call.op === 'select') return { data: applicant };
      if (call.table === 'hosts' && call.op === 'update') return { data: [{ id: HOST }] };
      if (call.table === 'host_documents' && call.op === 'select') return { data: [{ id: 'doc-old', storage_path: `${HOST}/mykad-old.pdf` }] };
      if (call.table === 'host_documents' && call.op === 'insert') return { data: { id: 'doc-new', kind: 'mykad' } };
      if (call.table === 'host_documents' && call.op === 'update') return { error: { code: '57014' } };
      return undefined;
    });
    expect((await POST(upload())).status).toBe(500);
    const removed = f.calls.find((c) => c.table === 'host_documents' && c.op === 'delete');
    expect(removed && hasFilter(removed, 'eq', 'id', 'doc-new')).toBe(true);
    // The previous paper's file is kept: it is still the active one.
    expect(removeObjects.mock.calls.flatMap((call) => call[1])).not.toContain(`${HOST}/mykad-old.pdf`);
  });
});

describe('an approved host saving their details', () => {
  const details = { display_name: 'Aina Cars', phone: '0123456789', bank_name: 'Maybank', bank_account_name: 'Aina', bank_account_no: '12345678' };

  it('says the details were not saved when no row was updated', async () => {
    fake((call) => (call.table === 'hosts' && call.op === 'update' ? { data: [] } : undefined));
    const result = await saveHostDetailsAction({}, form(details));
    expect(result.error?.[1]).toMatch(/not saved/);
    expect(result.ok).toBeUndefined();
  });

  it('says they were saved when the row was updated', async () => {
    fake((call) => (call.table === 'hosts' && call.op === 'update' ? { data: [{ id: 'host-1' }] } : undefined));
    expect((await saveHostDetailsAction({}, form(details))).ok?.[1]).toBe('Details saved.');
  });
});

describe('the terms an application records', () => {
  const now = '2031-01-05T03:00:00.000Z';
  it('keeps the time a waiting application was first sent', () => {
    expect(acceptedTerms({ status: 'applied', terms_accepted_at: '2031-01-01T00:00:00.000Z', terms_version: 2 }, 2, now)).toEqual({
      terms_version: 2,
      terms_accepted_at: '2031-01-01T00:00:00.000Z',
    });
  });
  it('records now for a new or rejected application, or when the terms changed since', () => {
    expect(acceptedTerms({ status: 'applied', terms_accepted_at: null, terms_version: null }, 2, now)).toEqual({ terms_version: 2, terms_accepted_at: now });
    expect(acceptedTerms({ status: 'rejected', terms_accepted_at: '2031-01-01T00:00:00.000Z', terms_version: 2 }, 2, now).terms_accepted_at).toBe(now);
    expect(acceptedTerms({ status: 'applied', terms_accepted_at: '2031-01-01T00:00:00.000Z', terms_version: 1 }, 2, now)).toEqual({ terms_version: 2, terms_accepted_at: now });
  });

  it('is what an edited waiting application saves', async () => {
    const waiting = { ...applicant, terms_accepted_at: '2031-01-01T00:00:00.000Z', terms_version: 2 };
    const f = fake((call) => {
      if (call.table === 'hosts' && call.op === 'select') return { data: waiting };
      if (call.table === 'host_documents') return { data: [{ id: 'd1', kind: 'mykad' }, { id: 'd2', kind: 'address_proof' }] };
      if (call.table === 'hosts' && call.op === 'update') return { data: [{ id: HOST }] };
      return undefined;
    });
    const result = await applyAsHostAction(
      {},
      form({
        legal_name: 'Aina Binti Ali', id_number: '900101145555', display_name: 'Aina', phone: '0123456789', address: '1 Jalan Contoh, Bangi',
        postcode: '43650', bank_name: 'Maybank', bank_account_name: 'Aina', bank_account_no: '12345678', accept_terms: 'on',
      }),
    );
    expect(result.ok).toBeDefined();
    expect(f.calls.find((c) => c.table === 'hosts' && c.op === 'update')?.payload).toMatchObject({ terms_accepted_at: '2031-01-01T00:00:00.000Z', terms_version: 2 });
  });
});

describe('approving a host', () => {
  const seen = '2031-01-04T00:00:00.000Z';
  const submitted = { ...applicant, postcode: '43000', terms_accepted_at: '2031-01-01T00:00:00.000Z', terms_version: 2, updated_at: seen, display_name: 'Aina' };

  it('is refused when the postcode is no longer on the allowed list', async () => {
    const f = fake((call) => {
      if (call.table === 'hosts' && call.op === 'select') return { data: submitted };
      if (call.table === 'host_documents') return { data: [{ id: 'd1', kind: 'mykad' }, { id: 'd2', kind: 'address_proof' }] };
      return undefined;
    });
    const result = await decideHostAction({}, form({ host_id: HOST, decision: 'approved', seen }));
    expect(result.error?.[1]).toMatch(/no longer on the list of allowed postcodes/);
    expect(f.calls.some((c) => c.table === 'hosts' && c.op === 'update')).toBe(false);
  });

  it('goes through when the postcode is still allowed', async () => {
    state.settings = { host_postcodes: ['43000', '43650'], host_terms_version: 2 };
    fake((call) => {
      if (call.table === 'hosts' && call.op === 'select') return { data: submitted };
      if (call.table === 'host_documents') return { data: [{ id: 'd1', kind: 'mykad' }, { id: 'd2', kind: 'address_proof' }] };
      if (call.table === 'hosts' && call.op === 'update') return { data: [{ id: HOST }] };
      return undefined;
    });
    expect((await decideHostAction({}, form({ host_id: HOST, decision: 'approved', seen }))).ok?.[1]).toBe('Host approved and emailed.');
  });
});
