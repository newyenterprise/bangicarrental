import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeHandler } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const mocks = vi.hoisted(() => ({
  ownerContact: vi.fn(),
  upcomingBookingsOfDriver: vi.fn(),
  ensureAgreementCurrent: vi.fn(),
  enqueueEmail: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }) }));
vi.mock('@/lib/audit', () => ({ audit: mocks.audit }));
vi.mock('@/lib/drivers', () => ({ ownerContact: mocks.ownerContact, upcomingBookingsOfDriver: mocks.upcomingBookingsOfDriver }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: mocks.ensureAgreementCurrent }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: mocks.enqueueEmail }));

const { decideDriverAction } = await import('@/app/admin/review/actions');

const DRIVER = '11111111-1111-4111-8111-111111111111';
const SEEN = '2031-01-01T00:00:00.000Z';
const driverRow = { id: DRIVER, owner_id: 'owner-1', full_name: 'Aina Test', status: 'submitted', updated_at: SEEN };
const docs = [
  { id: 'doc-1', driver_id: DRIVER, kind: 'identity', status: 'active' },
  { id: 'doc-2', driver_id: DRIVER, kind: 'licence', status: 'active' },
];

function form(decision = 'approved') {
  const f = new FormData();
  f.set('driver_id', DRIVER);
  f.set('decision', decision);
  f.set('seen', SEEN);
  f.set('reason', '');
  return f;
}

function setup(overrides: Partial<Record<'decisionInsert' | 'driverUpdate' | 'decisionDelete', ReturnType<FakeHandler>>> = {}) {
  const fake = fakeSupabase((call) => {
    if (call.table === 'drivers' && call.op === 'select') return { data: driverRow };
    if (call.table === 'documents') return { data: docs };
    if (call.table === 'verification_decisions' && call.op === 'insert') return overrides.decisionInsert ?? { data: { id: 'decision-1' } };
    if (call.table === 'drivers' && call.op === 'update') return overrides.driverUpdate ?? { data: [{ id: DRIVER }] };
    if (call.table === 'verification_decisions' && call.op === 'delete') return overrides.decisionDelete ?? { data: [{ id: 'decision-1' }] };
    return {};
  });
  state.client = fake.client;
  return fake;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ownerContact.mockResolvedValue({ email: 'renter@example.test', locale: 'ms' });
  mocks.upcomingBookingsOfDriver.mockResolvedValue([{ id: 'booking-1' }, { id: 'booking-2' }]);
  mocks.ensureAgreementCurrent.mockResolvedValue('created');
});

describe('decideDriverAction', () => {
  it('records the decision before changing the driver', async () => {
    const fake = setup();
    const result = await decideDriverAction({}, form());
    expect(result.ok).toBeDefined();
    const insert = fake.calls.findIndex((c) => c.table === 'verification_decisions' && c.op === 'insert');
    const update = fake.calls.findIndex((c) => c.table === 'drivers' && c.op === 'update');
    expect(insert).toBeGreaterThan(-1);
    expect(update).toBeGreaterThan(insert);
  });

  it('changes nothing and shows an error when the decision cannot be recorded', async () => {
    const fake = setup({ decisionInsert: { error: { message: 'insert failed' } } });
    const result = await decideDriverAction({}, form());
    expect(result.error).toBeDefined();
    expect(fake.calls.some((c) => c.table === 'drivers' && c.op === 'update')).toBe(false);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.ensureAgreementCurrent).not.toHaveBeenCalled();
  });

  it('removes the decision again when the renter changed the driver meanwhile', async () => {
    const fake = setup({ driverUpdate: { data: [] } });
    const result = await decideDriverAction({}, form());
    expect(result.error?.[1]).toMatch(/changed this driver/);
    expect(fake.calls.some((c) => c.table === 'verification_decisions' && c.op === 'delete')).toBe(true);
    expect(mocks.ensureAgreementCurrent).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', { error: { code: '57014' } }],
    ['removes nothing', { data: [] }],
  ])('tells the admin, and audits which decision row is left, when taking the decision back %s', async (_label, decisionDelete) => {
    setup({ driverUpdate: { data: [] }, decisionDelete });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await decideDriverAction({}, form());
    expect(result.error?.[1]).toMatch(/Decision record decision-1 could not be taken back/);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'driver.decision_rollback_failed', entityId: DRIVER, metadata: { decision_id: 'decision-1', decision: 'approved' } }),
    );
    expect(mocks.enqueueEmail).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('still prepares the agreements when the renter cannot be looked up or emailed', async () => {
    setup();
    mocks.ownerContact.mockRejectedValue(new Error('owner lookup failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await decideDriverAction({}, form());
    expect(result.ok?.[1]).toMatch(/2 agreement/);
    expect(mocks.ensureAgreementCurrent).toHaveBeenCalledTimes(2);
    // Logged without the renter's details.
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/renter@|Aina/);
    error.mockRestore();

    mocks.ownerContact.mockResolvedValue({ email: 'renter@example.test', locale: 'ms' });
    mocks.enqueueEmail.mockRejectedValueOnce(new Error('network'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup();
    expect((await decideDriverAction({}, form())).ok).toBeDefined();
    expect(mocks.ensureAgreementCurrent).toHaveBeenCalledTimes(4);
    quiet.mockRestore();
  });
});
