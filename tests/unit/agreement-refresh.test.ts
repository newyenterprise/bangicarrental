import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: vi.fn() }));
vi.mock('@/lib/pdf', () => ({ renderAgreementPdf: vi.fn() }));
vi.mock('@/lib/storage', () => ({ BUCKETS: { agreements: 'agreements' }, uploadPrivate: vi.fn() }));
vi.mock('@/lib/settings', () => ({
  getSettings: async () => ({ company_name: 'Bangi Enterprise', display_name: 'Bangi Car Rental', pickup_area: 'Bangi' }),
  localized: () => 'Terms',
}));
vi.mock('@/lib/drivers', () => ({
  listBookingDrivers: async () => [
    { id: 'd1', is_primary: true, status: 'approved', full_name: 'Aina Binti Ali', id_type: 'mykad', id_number: '900101-10-1234', licence_number: 'L1', licence_expiry: '2032-01-01' },
  ],
}));

const { agreementsForSigning, detailsHash, ensureAgreementCurrent } = await import('@/lib/agreements');

const booking = {
  id: 'b1', reference: 'BCR-TEST22', locale: 'ms', status: 'confirmed', model_id: 'm1', vehicle_id: 'v1', host_id: 'h1',
  starts_at: '2031-01-03T02:00:00Z', ends_at: '2031-01-05T02:00:00Z', days: 2, daily_rate_sen: 35000, rental_total_sen: 70000,
  deposit_sen: 50000, deposit_online: true, service_fee_sen: 3500, total_sen: 123500, customer_email: 'aina@example.test',
};
const vehicle = { id: 'v1', registration_no: 'ABC 1234', notes: '', area: 'Bangi' };
const host = { legal_name: 'Bangi Enterprise', is_business: true };
const templates = [
  { id: 'ms-1', locale: 'ms', version: 1, status: 'archived', title: 'Perjanjian', body: 'Deposit {{deposit}} dibayar semasa ambil.' },
  { id: 'ms-2', locale: 'ms', version: 2, status: 'published', title: 'Perjanjian', body: 'Jumlah dibayar {{total_paid}}, deposit {{deposit}}.' },
];
const hash = () =>
  detailsHash({ booking, vehicle, host, drivers: [{ id: 'd1', full_name: 'Aina Binti Ali', id_type: 'mykad', id_number: '900101-10-1234', licence_number: 'L1' }] } as never);

function answering(current: Record<string, unknown> | null) {
  const fake = fakeSupabase((call: FakeCall): FakeResult => {
    if (call.table === 'bookings') return { data: booking };
    if (call.table === 'vehicle_models') return { data: { id: 'm1', name: 'Nissan Serena' } };
    if (call.table === 'vehicles') return { data: vehicle };
    if (call.table === 'hosts') return { data: host };
    if (call.table === 'agreement_templates') return { data: templates };
    if (call.table === 'agreements' && call.op === 'select') return { data: current };
    if (call.table === 'agreements' && call.op === 'insert') return { data: { id: 'a2' } };
    return {};
  });
  state.client = fake.client;
  return fake;
}

beforeEach(() => vi.clearAllMocks());

describe('ensureAgreementCurrent after a new template is published', () => {
  it('regenerates an unsigned agreement made from the old template, from the published one', async () => {
    const fake = answering({ id: 'a1', version: 1, status: 'pending_signature', template_id: 'ms-1', details_hash: hash() });
    expect(await ensureAgreementCurrent('b1')).toBe('created');
    expect(fake.calls.find((c) => c.table === 'agreements' && c.op === 'update')?.payload).toEqual({ status: 'superseded' });
    const inserted = fake.calls.find((c) => c.table === 'agreements' && c.op === 'insert')?.payload as { template_id: string; rendered_body: string };
    expect(inserted.template_id).toBe('ms-2');
    expect(inserted.rendered_body).toBe('Jumlah dibayar RM1,235, deposit RM500.');
  });

  it('leaves a signed agreement made from the old template alone', async () => {
    const fake = answering({ id: 'a1', version: 1, status: 'signed', template_id: 'ms-1', details_hash: hash() });
    expect(await ensureAgreementCurrent('b1')).toBe('unchanged');
    expect(fake.calls.filter((c) => c.table === 'agreements' && c.op !== 'select')).toEqual([]);
  });

  it('leaves an unsigned agreement already made from the published template alone', async () => {
    const fake = answering({ id: 'a1', version: 1, status: 'pending_signature', template_id: 'ms-2', details_hash: hash() });
    expect(await ensureAgreementCurrent('b1')).toBe('unchanged');
    expect(fake.calls.filter((c) => c.table === 'agreements' && c.op !== 'select')).toEqual([]);
  });
});

describe('agreementsForSigning', () => {
  const made = { id: 'a1', version: 1, status: 'pending_signature' };

  it('reads the agreement afresh after making it, not from the first read', async () => {
    // The booking cannot be loaded here, so nothing is made; the second read is what counts.
    const fake = fakeSupabase((call: FakeCall): FakeResult => (call.table === 'agreements' ? { data: made } : {}));
    state.client = fake.client;
    const reads: boolean[] = [];
    const list = async (fresh: boolean) => {
      reads.push(fresh);
      return (fresh ? [made] : []) as never[];
    };
    const result = await agreementsForSigning('b1', true, list);
    expect(result.agreement).toEqual(made);
    expect(result.agreements).toEqual([made]);
    // The list is read again with `fresh`, and the current agreement through getCurrentAgreement, which opts out of the memo.
    expect(reads).toEqual([false, true]);
    expect(fake.calls.some((c) => c.table === 'agreements' && c.op === 'select' && c.filters.some(([, column]) => column === 'status'))).toBe(true);
  });

  it('reads once when the agreement is signed, or when the booking cannot have one yet', async () => {
    state.client = fakeSupabase(() => ({})).client;
    const signed = { id: 'a1', version: 1, status: 'signed' };
    const reads: boolean[] = [];
    const list = async (fresh: boolean) => {
      reads.push(fresh);
      return [signed] as never[];
    };
    expect((await agreementsForSigning('b1', true, list)).agreement).toEqual(signed);
    expect((await agreementsForSigning('b1', false, async () => [])).agreement).toBeNull();
    expect(reads).toEqual([false]);
  });
});
