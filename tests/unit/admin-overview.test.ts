import { describe, expect, it } from 'vitest';
import { hostChoices, hostFilterValue } from '@/lib/admin/host-filter';
import { bookingConcerns } from '@/lib/host/concerns';

const open = { status: 'confirmed', rental_status: 'not_started', handover_refused_at: null } as const;
const car = { listing_status: 'listed', road_tax_expiry: '2027-06-01', insurance_expiry: '2027-06-01' } as const;
const host = { status: 'approved' } as const;
const today = '2026-12-03';

describe('bookingConcerns', () => {
  it('has nothing to say about an upcoming booking on a listed car of an approved host', () => {
    expect(bookingConcerns({ booking: open, vehicle: car, host, todayKey: today })).toEqual([]);
  });

  it('flags a car that is paused, suspended or waiting for review', () => {
    for (const status of ['paused', 'suspended', 'pending_review'] as const) {
      expect(bookingConcerns({ booking: open, vehicle: { ...car, listing_status: status }, host, todayKey: today })).toEqual([{ kind: 'listing', status }]);
    }
  });

  it('flags expired papers but not a paper that expires today or has no date', () => {
    expect(bookingConcerns({ booking: open, vehicle: { ...car, road_tax_expiry: '2026-12-02', insurance_expiry: '2026-11-30' }, host, todayKey: today })).toEqual([
      { kind: 'paper', paper: 'road_tax' },
      { kind: 'paper', paper: 'insurance' },
    ]);
    expect(bookingConcerns({ booking: open, vehicle: { ...car, road_tax_expiry: today, insurance_expiry: null }, host, todayKey: today })).toEqual([]);
  });

  it('flags a host who is not approved', () => {
    expect(bookingConcerns({ booking: open, vehicle: car, host: { status: 'suspended' }, todayKey: today })).toEqual([{ kind: 'host', status: 'suspended' }]);
  });

  it('flags a booking whose host could not hand the car over, unless it is cancelled', () => {
    const refused = { status: 'confirmed', rental_status: 'not_started', handover_refused_at: '2026-12-03T01:00:00Z' } as const;
    expect(bookingConcerns({ booking: refused, vehicle: car, host, todayKey: today })).toEqual([{ kind: 'refused' }]);
    expect(bookingConcerns({ booking: { ...refused, status: 'cancelled' }, vehicle: car, host, todayKey: today })).toEqual([]);
  });

  it('ignores a booking that is no longer upcoming', () => {
    const onRental = { status: 'confirmed', rental_status: 'picked_up', handover_refused_at: null } as const;
    expect(bookingConcerns({ booking: onRental, vehicle: { ...car, listing_status: 'paused' }, host: { status: 'suspended' }, todayKey: today })).toEqual([]);
  });
});

describe('host filter', () => {
  const L = (ms: string) => ms;
  const hosts = [
    { id: '11111111-1111-4111-8111-111111111111', is_business: false, display_name: 'Zara', legal_name: 'Zara Binti Ali' },
    { id: '22222222-2222-4222-8222-222222222222', is_business: true, display_name: 'Bangi Car Rental', legal_name: 'Bangi Enterprise' },
    { id: '33333333-3333-4333-8333-333333333333', is_business: false, display_name: '', legal_name: 'Aina Binti Hassan' },
  ];

  it('lists the business first, then hosts by name', () => {
    expect(hostChoices(hosts, L).map((c) => c.id)).toEqual([hosts[1].id, hosts[2].id, hosts[0].id]);
    expect(hostChoices(hosts, L)[0].label).toBe('Perniagaan · Bangi Car Rental');
  });

  it('accepts only a host id that is in the list', () => {
    const choices = hostChoices(hosts, L);
    expect(hostFilterValue(hosts[0].id, choices)).toBe(hosts[0].id);
    expect(hostFilterValue('44444444-4444-4444-8444-444444444444', choices)).toBe('');
    expect(hostFilterValue("x'); drop table hosts;--", choices)).toBe('');
    expect(hostFilterValue(undefined, choices)).toBe('');
    expect(hostFilterValue([hosts[0].id], choices)).toBe('');
  });
});
