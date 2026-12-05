import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type FakeHandler } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const mocks = vi.hoisted(() => ({
  ownerContact: vi.fn(),
  upcomingBookingsOfDriver: vi.fn(),
  ensureAgreementCurrent: vi.fn(),
  enqueueEmail: vi.fn(),
  audit: vi.fn(),
  assertAdmin: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ assertAdmin: mocks.assertAdmin }));
vi.mock('@/lib/audit', () => ({ audit: mocks.audit }));
vi.mock('@/lib/drivers', () => ({ ownerContact: mocks.ownerContact, upcomingBookingsOfDriver: mocks.upcomingBookingsOfDriver }));
vi.mock('@/lib/agreements', () => ({ ensureAgreementCurrent: mocks.ensureAgreementCurrent }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail: mocks.enqueueEmail }));

const { decideDriverAction, waivePermitAction } = await import('@/app/admin/review/actions');

const DRIVER = '11111111-1111-4111-8111-111111111111';
const SEEN = '2031-01-01T00:00:00.000Z';
const baseDriver = {
  id: DRIVER,
  owner_id: 'owner-1',
  full_name: 'Aina Test',
  status: 'submitted',
  updated_at: SEEN,
  nationality: 'MY',
  licence_country: 'MY',
  permit_waived_at: null as string | null,
};
let driverRow = { ...baseDriver };
const baseDocs = [
  { id: 'doc-1', driver_id: DRIVER, kind: 'identity', variant: 'main', status: 'active' },
  { id: 'doc-2', driver_id: DRIVER, kind: 'licence', variant: 'main', status: 'active' },
];
let docs = [...baseDocs];
const permitDoc = { id: 'doc-3', driver_id: DRIVER, kind: 'licence', variant: 'permit', status: 'active' };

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
  driverRow = { ...baseDriver };
  docs = [...baseDocs];
  mocks.assertAdmin.mockResolvedValue({ id: 'admin-1', email: 'admin@example.test', role: 'admin' });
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

  describe('the international driving permit', () => {
    it('refuses to approve a Malaysian with a UK licence and no permit', async () => {
      driverRow = { ...baseDriver, nationality: 'MY', licence_country: 'GB' };
      const fake = setup();
      const result = await decideDriverAction({}, form());
      expect(result.error?.[1]).toMatch(/international driving permit/);
      expect(fake.calls.some((c) => c.table === 'verification_decisions')).toBe(false);
      expect(fake.calls.some((c) => c.table === 'drivers' && c.op === 'update')).toBe(false);
    });

    it('approves a Malaysian with a UK licence once the permit is uploaded', async () => {
      driverRow = { ...baseDriver, nationality: 'MY', licence_country: 'GB' };
      docs = [...baseDocs, permitDoc];
      setup();
      expect((await decideDriverAction({}, form())).ok).toBeDefined();
    });

    it('approves a Malaysian with a UK licence after the permit was waived', async () => {
      driverRow = { ...baseDriver, nationality: 'MY', licence_country: 'GB', permit_waived_at: '2030-12-31T00:00:00.000Z' };
      setup();
      expect((await decideDriverAction({}, form())).ok).toBeDefined();
    });

    it('approves a Singaporean with a Singapore licence without a permit', async () => {
      driverRow = { ...baseDriver, nationality: 'SG', licence_country: 'SG' };
      setup();
      expect((await decideDriverAction({}, form())).ok).toBeDefined();
    });
  });

  describe('a driver without both countries', () => {
    it('refuses to approve a passport driver submitted before the countries were asked, and asks for a correction', async () => {
      for (const countries of [
        { nationality: null, licence_country: null },
        { nationality: 'GB', licence_country: null },
        { nationality: null, licence_country: 'GB' },
      ]) {
        driverRow = { ...baseDriver, ...countries } as unknown as typeof baseDriver;
        const fake = setup();
        const result = await decideDriverAction({}, form());
        expect(result.error?.[1]).toMatch(/nationality and licence country.*Request a correction/);
        expect(result.error?.[0]).toMatch(/Minta pembetulan/);
        expect(fake.calls.some((c) => c.table === 'verification_decisions')).toBe(false);
        expect(fake.calls.some((c) => c.table === 'drivers' && c.op === 'update')).toBe(false);
      }
    });

    it('still lets the admin request the correction', async () => {
      driverRow = { ...baseDriver, nationality: null, licence_country: null } as unknown as typeof baseDriver;
      setup();
      const f = form('correction_requested');
      f.set('reason', 'Add your nationality and licence country.');
      expect((await decideDriverAction({}, f)).ok).toBeDefined();
    });

    it('approves a MyKad driver backfilled as Malaysian with a Malaysian licence', async () => {
      driverRow = { ...baseDriver, nationality: 'MY', licence_country: 'MY' };
      setup();
      expect((await decideDriverAction({}, form())).ok).toBeDefined();
    });
  });
});

describe('waivePermitAction', () => {
  function waiveForm(reason = 'Permit seen in person at the counter', seen = SEEN) {
    const f = new FormData();
    f.set('driver_id', DRIVER);
    f.set('reason', reason);
    f.set('seen', seen);
    return f;
  }

  it('waives a needed permit with the reason, guarded on what the admin saw, and audits the reason only', async () => {
    driverRow = { ...baseDriver, licence_country: 'GB' };
    const fake = setup();
    const result = await waivePermitAction({}, waiveForm());
    expect(result.ok).toBeDefined();
    const update = fake.calls.find((c) => c.table === 'drivers' && c.op === 'update');
    expect(update?.payload).toMatchObject({ permit_waived_by: 'admin-1', permit_waived_reason: 'Permit seen in person at the counter' });
    expect((update?.payload as { permit_waived_at: string }).permit_waived_at).toBeTruthy();
    expect(update?.filters).toContainEqual(['eq', 'updated_at', SEEN]);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'driver.permit_waived', entityType: 'driver', entityId: DRIVER, metadata: { reason: 'Permit seen in person at the counter' } }),
    );
  });

  it('needs a reason', async () => {
    driverRow = { ...baseDriver, licence_country: 'GB' };
    const fake = setup();
    expect((await waivePermitAction({}, waiveForm('  '))).error).toBeDefined();
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuses when the renter changed the driver since the page was opened', async () => {
    driverRow = { ...baseDriver, licence_country: 'GB', updated_at: '2031-01-02T00:00:00.000Z' };
    const fake = setup();
    expect((await waivePermitAction({}, waiveForm())).error?.[1]).toMatch(/changed this driver/);
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('refuses when the update finds the driver changed meanwhile', async () => {
    driverRow = { ...baseDriver, licence_country: 'GB' };
    setup({ driverUpdate: { data: [] } });
    expect((await waivePermitAction({}, waiveForm())).error?.[1]).toMatch(/changed this driver/);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuses for a licence that needs no permit, and for anyone but an admin', async () => {
    driverRow = { ...baseDriver, licence_country: 'SG' };
    const fake = setup();
    expect((await waivePermitAction({}, waiveForm())).error).toBeDefined();
    mocks.assertAdmin.mockRejectedValue(new Error('forbidden'));
    driverRow = { ...baseDriver, licence_country: 'GB' };
    expect((await waivePermitAction({}, waiveForm())).error?.[1]).toMatch(/not allowed/);
    expect(fake.calls.some((c) => c.op === 'update')).toBe(false);
  });
});
