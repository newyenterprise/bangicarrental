import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({ assertAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }) }));
vi.mock('@/lib/audit', () => ({ audit }));

const { publishAction } = await import('@/app/admin/agreement/actions');

const ID = '11111111-1111-4111-8111-111111111111';
const FULL = 'Ambil: {{pickup_place}}. Pulang: {{ return_place }}. Penghantaran: {{delivery_fees}}.';
const draft = (body: string) => ({ id: ID, locale: 'ms', version: 3, status: 'draft', body });

let calls: FakeCall[];
let carsInUse = 0;
let tripsInUse = 0;
function setup(body: string) {
  const fake = fakeSupabase((call) => {
    if (call.table === 'agreement_templates' && call.op === 'select') return { data: draft(body) };
    if (call.table === 'agreement_templates' && call.op === 'update') return { data: [{ id: ID, version: 2 }] };
    if (call.table === 'vehicles') return { count: carsInUse };
    if (call.table === 'bookings') return { count: tripsInUse };
    return {};
  });
  calls = fake.calls;
  state.client = fake.client;
}
const form = () => {
  const f = new FormData();
  f.set('template_id', ID);
  return f;
};
const writes = () => calls.filter((c) => c.table === 'agreement_templates' && c.op === 'update');

beforeEach(() => {
  vi.clearAllMocks();
  carsInUse = 0;
  tripsInUse = 0;
});

describe('publishAction: the place placeholders', () => {
  it('refuses a text without them while a car offers KLIA or delivery, naming what is missing', async () => {
    carsInUse = 1;
    setup('Deposit {{deposit}}. Ambil: {{pickup_place}}.');
    const result = await publishAction({}, form());
    expect(result.ok).toBeUndefined();
    expect(result.error?.[1]).toContain('{{return_place}}, {{delivery_fees}}');
    expect(result.error?.[1]).not.toContain('{{pickup_place}}');
    expect(result.error?.[0]).toContain('{{return_place}}, {{delivery_fees}}');
    expect(writes()).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
    const cars = calls.find((c) => c.table === 'vehicles');
    expect(cars && hasFilter(cars, 'or', 'klia_enabled.eq.true,delivery_enabled.eq.true')).toBe(true);
  });

  it('refuses it while an unfinished booking is away from the host, even with no car on the options', async () => {
    tripsInUse = 2;
    setup('Deposit {{deposit}}.');
    const result = await publishAction({}, form());
    expect(result.error?.[1]).toContain('{{pickup_place}}, {{return_place}}, {{delivery_fees}}');
    expect(writes()).toHaveLength(0);
    const trips = calls.find((c) => c.table === 'bookings');
    expect(trips && hasFilter(trips, 'not', 'status', 'in.(cancelled,expired)')).toBe(true);
    expect(trips && hasFilter(trips, 'neq', 'rental_status', 'returned')).toBe(true);
    expect(trips && hasFilter(trips, 'or', 'pickup_place.neq.host,return_place.neq.host')).toBe(true);
  });

  it('publishes a text with all three, with or without spaces in the braces, while places are in use', async () => {
    carsInUse = 3;
    tripsInUse = 3;
    setup(FULL);
    const result = await publishAction({}, form());
    expect(result.error).toBeUndefined();
    expect(result.ok?.[1]).toMatch(/Version 3 published/);
    expect(writes()).toHaveLength(2);
  });

  it('publishes a text without them while nothing uses a place', async () => {
    setup('Deposit {{deposit}}.');
    const result = await publishAction({}, form());
    expect(result.ok?.[1]).toMatch(/Version 3 published/);
    expect(writes()).toHaveLength(2);
  });
});
