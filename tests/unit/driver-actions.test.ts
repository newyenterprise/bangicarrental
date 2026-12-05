import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Driver } from '@/lib/types';
import { fakeSupabase, type FakeHandler } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, owned: null as unknown }));
const mocks = vi.hoisted(() => ({ audit: vi.fn(), enqueueEmail: vi.fn(), redirect: vi.fn() }));

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/auth', () => ({ getSessionUser: async () => ({ id: 'owner-1', email: 'renter@example.test', role: 'renter' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));
vi.mock('@/lib/audit', () => ({ audit: mocks.audit }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: mocks.enqueueEmail }));
vi.mock('@/lib/renter/data', () => ({
  UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  getOwnedBooking: async () => null,
}));
vi.mock('@/lib/drivers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/drivers')>()),
  getOwnedDriver: async () => state.owned,
  driverOnActiveRental: async () => false,
}));

const { saveDriver, submitDriver } = await import('@/app/(site)/account/drivers/[driverId]/actions');

const DRIVER = '22222222-2222-4222-8222-222222222222';
const USER = { id: 'owner-1', email: 'renter@example.test', role: 'renter' };

const driver = (over: Partial<Driver> = {}): Driver => ({
  id: DRIVER,
  owner_id: 'owner-1',
  is_self: true,
  full_name: 'Aina Binti Ali',
  id_type: 'mykad',
  id_number: '900101-10-1234',
  date_of_birth: '1990-01-01',
  phone: '0123456789',
  address: '1 Jalan Contoh, Bangi',
  licence_number: 'L1234567',
  licence_expiry: '2040-01-01',
  nationality: 'MY',
  licence_country: 'MY',
  permit_waived_at: null,
  permit_waived_by: null,
  permit_waived_reason: null,
  status: 'draft',
  correction_reason: null,
  submitted_at: null,
  reviewed_at: null,
  created_at: '2030-01-01T00:00:00Z',
  updated_at: '2030-01-01T00:00:00Z',
  ...over,
});

const MAIN_DOCS = [
  { id: 'doc-1', driver_id: DRIVER, kind: 'identity', variant: 'main', status: 'active' },
  { id: 'doc-2', driver_id: DRIVER, kind: 'licence', variant: 'main', status: 'active' },
];

function setup(owned: Driver, docs: unknown[] = MAIN_DOCS, driverUpdate: ReturnType<FakeHandler> = { data: [{ id: DRIVER }] }) {
  state.owned = { user: USER, driver: owned };
  const fake = fakeSupabase((call) => {
    if (call.table === 'documents') return { data: docs };
    if (call.table === 'drivers' && call.op === 'update') return driverUpdate;
    return {};
  });
  state.client = fake.client;
  return fake;
}

function detailsForm(over: Record<string, string> = {}) {
  const values: Record<string, string> = {
    driver_id: DRIVER,
    full_name: 'Aina Binti Ali',
    id_type: 'mykad',
    id_number: '900101-10-1234',
    date_of_birth: '1990-01-01',
    phone: '0123456789',
    address: '1 Jalan Contoh, Bangi',
    licence_number: 'L1234567',
    licence_expiry: '2040-01-01',
    nationality: 'MY',
    licence_country: 'MY',
    ...over,
  };
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('saveDriver', () => {
  it('needs both countries, each a known code', async () => {
    const fake = setup(driver());
    const missing = await saveDriver({}, detailsForm({ licence_country: '', nationality: '' }));
    expect(missing.errors).toMatchObject({ licence_country: 'errRequired', nationality: 'errRequired' });
    const unknown = await saveDriver({}, detailsForm({ licence_country: 'XX' }));
    expect(unknown.errors).toMatchObject({ licence_country: 'errRequired' });
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('saves both countries in capitals', async () => {
    const fake = setup(driver({ nationality: null, licence_country: null, id_type: 'passport' }));
    const result = await saveDriver({}, detailsForm({ id_type: 'passport', nationality: 'sg', licence_country: 'sg' }));
    expect(result.saved).toBe(true);
    const update = fake.calls.find((c) => c.table === 'drivers' && c.op === 'update');
    expect(update?.payload).toMatchObject({ nationality: 'SG', licence_country: 'SG' });
  });

  it('returns an approved driver to draft when the licence country changes, and clears a permit waiver', async () => {
    const fake = setup(driver({ status: 'approved', permit_waived_at: '2030-06-01T00:00:00Z', permit_waived_by: 'admin-1', permit_waived_reason: 'Seen in person' }));
    const result = await saveDriver({}, detailsForm({ licence_country: 'GB' }));
    expect(result.saved).toBe(true);
    const update = fake.calls.find((c) => c.table === 'drivers' && c.op === 'update');
    expect(update?.payload).toMatchObject({
      status: 'draft',
      licence_country: 'GB',
      permit_waived_at: null,
      permit_waived_by: null,
      permit_waived_reason: null,
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'driver.approval_withdrawn', entityId: DRIVER }));
    // Never an ID number in the audit log.
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toMatch(/900101|L1234567/);
  });

  it('keeps a permit waiver when the licence country stays the same', async () => {
    const fake = setup(driver({ licence_country: 'GB', permit_waived_at: '2030-06-01T00:00:00Z' }));
    await saveDriver({}, detailsForm({ licence_country: 'GB', phone: '0199999999' }));
    const update = fake.calls.find((c) => c.table === 'drivers' && c.op === 'update');
    expect(update?.payload).not.toHaveProperty('permit_waived_at');
  });
});

describe('submitDriver', () => {
  const submitForm = () => {
    const f = new FormData();
    f.set('driver_id', DRIVER);
    return f;
  };

  it('refuses a driver without a licence country', async () => {
    const fake = setup(driver({ id_type: 'passport', nationality: 'SG', licence_country: null }));
    expect(await submitDriver({}, submitForm())).toEqual({ error: 'errIncomplete' });
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('refuses a UK licence without the international driving permit', async () => {
    const fake = setup(driver({ licence_country: 'GB' }));
    expect(await submitDriver({}, submitForm())).toEqual({ error: 'errIncomplete' });
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('submits a UK licence with the permit', async () => {
    const fake = setup(driver({ licence_country: 'GB' }), [...MAIN_DOCS, { id: 'doc-3', driver_id: DRIVER, kind: 'licence', variant: 'permit', status: 'active' }]);
    await submitDriver({}, submitForm());
    expect(fake.calls.find((c) => c.table === 'drivers' && c.op === 'update')?.payload).toMatchObject({ status: 'submitted' });
    expect(mocks.redirect).toHaveBeenCalled();
  });
});
