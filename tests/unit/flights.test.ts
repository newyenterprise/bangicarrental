import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase, hasFilter, type FakeCall } from './fake-supabase';

const state = vi.hoisted(() => ({ client: null as unknown }));
const enqueueEmail = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.client }));
vi.mock('@/lib/email/outbox', () => ({ enqueueEmail }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { updateFlight } = await import('@/lib/flights');

const renter = { id: 'renter-1', email: 'renter@example.test', role: 'renter' } as const;
// Pickup 10 Mar 2099 at 10:00 in Kuala Lumpur (02:00 UTC), at KLIA Terminal 1, the return to an address.
const baseBooking = {
  id: 'b1',
  reference: 'BCR-FLY001',
  renter_id: 'renter-1',
  host_id: 'h1',
  status: 'confirmed',
  rental_status: 'not_started',
  starts_at: '2099-03-10T02:00:00.000Z',
  ends_at: '2099-03-12T02:00:00.000Z',
  pickup_place: 'klia_t1',
  return_place: 'address',
  return_address: '12 Jalan Rahsia, Bangi',
  flight_number: 'MH100',
  flight_arrives_at: '2099-03-10T00:00:00.000Z',
  return_flight_number: null,
};
let booking: Record<string, unknown>;
let host: { is_business: boolean; user_id: string | null };
let calls: FakeCall[];

function world() {
  const fake = fakeSupabase((call) => {
    if (call.table === 'bookings' && call.op === 'select') return { data: { ...booking } };
    if (call.table === 'bookings' && call.op === 'update') return { data: [{ id: booking.id }] };
    if (call.table === 'hosts') return { data: host };
    if (call.table === 'profiles') return { data: { locale: 'en' } };
    return {};
  });
  calls = fake.calls;
  state.client = fake.client;
}

const input = { flightNumber: 'mh 123', flightArrivesAt: '2099-03-10T08:30' };
const updates = () => calls.filter((c) => c.table === 'bookings' && c.op === 'update');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2099-03-09T12:00:00Z'));
  booking = { ...baseBooking };
  host = { is_business: false, user_id: 'host-user' };
  world();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('changing the flight of a KLIA pickup', () => {
  it('refuses another user and changes nothing', async () => {
    const result = await updateFlight('b1', { ...renter, id: 'someone-else' }, input);
    expect(result).toBe('not_allowed');
    expect(updates()).toHaveLength(0);
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses 1 h 59 min before pickup, and allows it at 2 hours', async () => {
    vi.setSystemTime(new Date('2099-03-10T00:01:00Z'));
    expect(await updateFlight('b1', renter, input)).toBe('too_late');
    expect(updates()).toHaveLength(0);
    expect(enqueueEmail).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2099-03-10T00:00:00Z'));
    expect(await updateFlight('b1', renter, { ...input, flightArrivesAt: '2099-03-10T09:00' })).toBe('updated');
  });

  it('refuses a booking picked up at the host', async () => {
    booking = { ...baseBooking, pickup_place: 'host', flight_number: null, flight_arrives_at: null };
    world();
    expect(await updateFlight('b1', renter, input)).toBe('not_klia');
    expect(updates()).toHaveLength(0);
  });

  it('refuses a booking that is cancelled or already picked up', async () => {
    booking = { ...baseBooking, status: 'cancelled' };
    world();
    expect(await updateFlight('b1', renter, input)).toBe('not_allowed');
    booking = { ...baseBooking, rental_status: 'picked_up' };
    world();
    expect(await updateFlight('b1', renter, input)).toBe('not_allowed');
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('applies the same flight checks as a new booking', async () => {
    expect(await updateFlight('b1', renter, { ...input, flightNumber: 'not a flight' })).toBe('invalid_flight_number');
    expect(await updateFlight('b1', renter, { ...input, flightArrivesAt: '2099-03-10T10:30' })).toBe('after_pickup');
    expect(await updateFlight('b1', renter, { ...input, flightArrivesAt: '2099-03-09T21:59' })).toBe('too_early');
    expect(updates()).toHaveLength(0);
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('saves the new flight, audits it without the address, and queues one email to the host with the new values', async () => {
    expect(await updateFlight('b1', renter, input)).toBe('updated');

    const [update] = updates();
    expect(update.payload).toMatchObject({ flight_number: 'MH123', flight_arrives_at: '2099-03-10T00:30:00.000Z', return_flight_number: null });
    // Guarded: only the renter's own booking, still open, and only until 2 hours before pickup.
    expect(hasFilter(update, 'eq', 'id', 'b1')).toBe(true);
    expect(hasFilter(update, 'eq', 'renter_id', 'renter-1')).toBe(true);
    expect(hasFilter(update, 'eq', 'rental_status', 'not_started')).toBe(true);

    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    const email = enqueueEmail.mock.calls[0][0];
    expect(email).toMatchObject({
      to: 'host',
      locale: 'en',
      template: 'host_flight_changed',
      bookingId: 'b1',
      data: { flight_number: 'MH123', flight_arrives_at: '2099-03-10T00:30:00.000Z' },
    });
    expect(email.dedupeKey).toMatch(/^host_flight_changed:b1:/);
    expect(JSON.stringify(email)).not.toContain('Jalan Rahsia');

    expect(audit).toHaveBeenCalledTimes(1);
    const entry = audit.mock.calls[0][0];
    expect(entry).toMatchObject({ action: 'booking.flight_changed', bookingId: 'b1' });
    expect(entry.metadata).toMatchObject({
      from: { flight_number: 'MH100', flight_arrives_at: '2099-03-10T00:00:00.000Z' },
      to: { flight_number: 'MH123', flight_arrives_at: '2099-03-10T00:30:00.000Z' },
    });
    expect(JSON.stringify(entry)).not.toContain('Jalan Rahsia');
  });

  it('keeps a departing flight only for a KLIA return, and checks it', async () => {
    booking = { ...baseBooking, return_place: 'klia_t2', return_address: null };
    world();
    expect(await updateFlight('b1', renter, { ...input, returnFlightNumber: '??' })).toBe('invalid_flight_number');
    expect(await updateFlight('b1', renter, { ...input, returnFlightNumber: 'ak 52' })).toBe('updated');
    expect(updates()[0].payload).toMatchObject({ return_flight_number: 'AK52' });
  });

  it('tells the admin instead for a business car', async () => {
    host = { is_business: true, user_id: null };
    world();
    expect(await updateFlight('b1', renter, input)).toBe('updated');
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(enqueueEmail.mock.calls[0][0]).toMatchObject({ to: 'admin', template: 'host_flight_changed' });
  });
});
