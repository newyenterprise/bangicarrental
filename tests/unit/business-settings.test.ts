import { beforeEach, describe, expect, it, vi } from 'vitest';
import { businessHostNames } from '@/lib/host/rules';
import { fakeSupabase, hasFilter, type FakeCall, type FakeResult } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown, settings: {} as Record<string, unknown> }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }) }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/settings', () => ({ getSettings: async () => state.settings, getLaunchStatus: async () => ({}) }));

const { saveSettingsAction } = await import('@/app/admin/settings/actions');

const saved = {
  company_name: 'Bangi Car Rental Sdn Bhd',
  display_name: 'Bangi Car Rental',
  contact_phone: '',
  contact_email: '',
  pickup_area: 'Bangi',
  pickup_instructions_ms: '',
  pickup_instructions_en: '',
  operating_hours_ms: '',
  operating_hours_en: '',
  cancellation_terms_ms: '',
  cancellation_terms_en: '',
  lead_time_hours: 24,
  verification_deadline_hours: 12,
  hold_minutes: 30,
  host_response_hours: 12,
  payment_window_hours: 12,
  max_rental_days: 30,
  document_retention_days: 90,
  email_from: '',
  email_reply_to: '',
  admin_alert_email: '',
  payment_provider: 'billplz',
};

function form(over: Record<string, string> = {}) {
  const f = new FormData();
  for (const [key, value] of Object.entries({ ...saved, ...over })) f.set(key, String(value));
  return f;
}

function answerWith(host: Record<string, string>, answer: (call: FakeCall) => FakeResult | undefined = () => undefined) {
  const fake = fakeSupabase((call) => {
    const special = answer(call);
    if (special) return special;
    if (call.table === 'hosts' && call.op === 'select') return { data: { id: 'business-host', ...host } };
    return {};
  });
  state.client = fake.client;
  return fake;
}
const hostUpdate = (calls: FakeCall[]) => calls.find((c) => c.table === 'hosts' && c.op === 'update');

beforeEach(() => {
  vi.clearAllMocks();
  state.settings = { ...saved };
});

describe('the business host follows the business settings', () => {
  it('takes the legal name from the company name, or the display name when there is none', () => {
    expect(businessHostNames({ company_name: ' Bangi Car Rental Sdn Bhd ', display_name: 'Bangi Car Rental' })).toEqual({ legal_name: 'Bangi Car Rental Sdn Bhd', display_name: 'Bangi Car Rental' });
    expect(businessHostNames({ company_name: '  ', display_name: 'Bangi Car Rental' })).toEqual({ legal_name: 'Bangi Car Rental', display_name: 'Bangi Car Rental' });
  });

  it('renames the business host in the same save, and audits it', async () => {
    const fake = answerWith({ legal_name: 'Bangi Car Rental Sdn Bhd', display_name: 'Bangi Car Rental' });
    const result = await saveSettingsAction({}, form({ company_name: 'Bangi Kereta Sdn Bhd', display_name: 'Bangi Kereta' }));
    expect(result.ok).toEqual(['Tetapan disimpan.', 'Settings saved.']);
    expect(fake.calls.some((c) => c.table === 'app_settings' && c.op === 'update')).toBe(true);
    const update = hostUpdate(fake.calls);
    expect(update?.payload).toMatchObject({ legal_name: 'Bangi Kereta Sdn Bhd', display_name: 'Bangi Kereta' });
    expect(update && hasFilter(update, 'eq', 'id', 'business-host')).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'settings.updated' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'host.business_names_updated', entityType: 'host', entityId: 'business-host', metadata: { changed: ['legal_name', 'display_name'] } }));
  });

  it('brings a business host that fell out of step back in line even when no setting changed', async () => {
    const fake = answerWith({ legal_name: 'Old Name', display_name: 'Bangi Car Rental' });
    expect((await saveSettingsAction({}, form())).ok).toEqual(['Tetapan disimpan.', 'Settings saved.']);
    expect(fake.calls.some((c) => c.table === 'app_settings' && c.op === 'update')).toBe(false);
    expect(hostUpdate(fake.calls)?.payload).toMatchObject({ legal_name: 'Bangi Car Rental Sdn Bhd' });
  });

  it('changes nothing when the settings and the host already agree', async () => {
    const fake = answerWith({ legal_name: 'Bangi Car Rental Sdn Bhd', display_name: 'Bangi Car Rental' });
    expect((await saveSettingsAction({}, form())).ok).toEqual(['Tiada perubahan.', 'Nothing changed.']);
    expect(fake.calls.filter((c) => c.op === 'update')).toEqual([]);
  });

  it('says so when the settings saved but the host could not be renamed', async () => {
    answerWith({ legal_name: 'Bangi Car Rental Sdn Bhd', display_name: 'Bangi Car Rental' }, (call) =>
      call.table === 'hosts' && call.op === 'update' ? { error: { message: 'failed' } } : undefined,
    );
    const result = await saveSettingsAction({}, form({ display_name: 'Bangi Kereta' }));
    expect(result.error?.[1]).toMatch(/business host/);
  });
});

describe('the request-first times', () => {
  it('saves the time to answer and the time to pay, each from 1 to 72 hours', async () => {
    const fake = answerWith({ legal_name: 'Bangi Car Rental Sdn Bhd', display_name: 'Bangi Car Rental' });
    expect((await saveSettingsAction({}, form({ host_response_hours: '24', payment_window_hours: '6' }))).ok).toEqual(['Tetapan disimpan.', 'Settings saved.']);
    expect(fake.calls.find((c) => c.table === 'app_settings' && c.op === 'update')?.payload).toMatchObject({ host_response_hours: 24, payment_window_hours: 6 });
  });

  it('refuses either outside 1 to 72 hours, and saves nothing', async () => {
    const cases: Record<string, string>[] = [{ host_response_hours: '0' }, { host_response_hours: '73' }, { payment_window_hours: '0' }, { payment_window_hours: '73' }, { payment_window_hours: '2.5' }];
    for (const over of cases) {
      const fake = answerWith({ legal_name: 'Bangi Car Rental Sdn Bhd', display_name: 'Bangi Car Rental' });
      const result = await saveSettingsAction({}, form(over));
      expect(result.error?.[1], JSON.stringify(over)).toBe(`Check these fields: ${Object.keys(over)[0]}`);
      expect(fake.calls.filter((c) => c.op === 'update')).toEqual([]);
    }
  });
});
