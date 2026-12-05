import { describe, expect, it } from 'vitest';
import { HOST_BOOKING_TEMPLATES, renderEmail } from '@/lib/email/templates';
import type { Booking, Settings } from '@/lib/types';

const settings = {
  display_name: 'Bangi Car Rental',
  verification_deadline_hours: 24,
  klia_t1_instructions_ms: 'Jumpa di Pintu 3, Aras 1.',
  klia_t1_instructions_en: 'Meet at Door 3, Level 1.',
  klia_t2_instructions_ms: 'Jumpa di Pintu 5.',
  klia_t2_instructions_en: 'Meet at Door 5.',
} as Settings;

const ADDRESS = '12 Jalan Rahsia, Seksyen 9, Bangi';

// Pickup at KLIA Terminal 1 on 3 Jan 2031 at 10:00 Kuala Lumpur, the return delivered from an address 18.2 km away.
const booking = (over: Partial<Booking> = {}): Booking =>
  ({
    id: 'b1',
    reference: 'BCR-PLACE1',
    customer_name: 'Aina Binti Ali',
    customer_email: 'aina@example.test',
    locale: 'ms',
    model_id: 'm1',
    vehicle_id: 'v1',
    host_id: 'h1',
    starts_at: '2031-01-03T02:00:00Z',
    ends_at: '2031-01-05T02:00:00Z',
    status: 'confirmed',
    payment_status: 'paid',
    rental_status: 'not_started',
    days: 2,
    rental_total_sen: 70000,
    deposit_sen: 50000,
    service_fee_pct: 5,
    service_fee_sen: 3500,
    host_earnings_sen: 70000 + 6000 + 4400,
    deposit_online: true,
    total_sen: 70000 + 3500 + 6000 + 4400 + 50000,
    host_respond_by: '2031-01-01T02:00:00Z',
    pay_by: null,
    pickup_place: 'klia_t1',
    return_place: 'address',
    pickup_address: null,
    pickup_place_id: null,
    pickup_distance_m: null,
    return_address: ADDRESS,
    return_place_id: 'place-1',
    return_distance_m: 18200,
    pickup_fee_sen: 6000,
    return_fee_sen: 4400,
    flight_number: 'MH123',
    flight_arrives_at: '2031-01-03T01:00:00Z',
    return_flight_number: null,
    paid_at: '2030-12-20T02:00:00Z',
    created_at: '2030-12-20T02:00:00Z',
    ...over,
  }) as Booking;

const render = (template: Parameters<typeof renderEmail>[0], b: Booking, locale: 'ms' | 'en' = 'en', data: Record<string, unknown> = {}) =>
  renderEmail(template, { booking: b, modelName: 'Perodua Myvi', registrationNo: 'WXY 1234', settings, locale, data, appUrl: 'https://x.test' });

describe('places in emails', () => {
  it.each(['ms', 'en'] as const)('gives the host of a request the place kind and the distance, never the address (%s)', (locale) => {
    const email = render('host_request_received', booking({ status: 'pending_payment', payment_status: 'unpaid', approval_status: 'pending' }), locale);
    const all = email.html + email.text;
    expect(all).not.toContain('Jalan Rahsia');
    expect(email.text).toContain('19 km');
    expect(email.text).toContain('KLIA Terminal 1');
    expect(email.text).toContain(locale === 'en' ? 'Renter’s address' : 'Alamat penyewa');
  });

  it.each([
    ['ms', 'Penghantaran dan pengambilan: RM104'],
    ['en', 'Delivery and collection: RM104'],
  ] as const)('lists the delivery fees in the payment confirmation (%s)', (locale, line) => {
    const email = render('payment_confirmed', booking(), locale);
    expect(email.text).toContain(line);
    expect(email.text).toContain('KLIA Terminal 1');
    // The renter's own email names their address and the flight.
    expect(email.text).toContain(ADDRESS);
    expect(email.text).toContain('MH123');
    expect(email.text).toContain('RM1,339');
  });

  it('shows a booking made before places as the host location with no delivery row', () => {
    const old = booking({
      pickup_place: 'host', return_place: 'host', return_address: null, return_place_id: null, return_distance_m: null,
      pickup_fee_sen: 0, return_fee_sen: 0, flight_number: null, flight_arrives_at: null, total_sen: 123500,
    });
    for (const template of ['payment_confirmed', 'admin_booking_paid', 'host_booking_paid', 'ready_for_pickup'] as const) {
      const email = render(template, old, 'en');
      expect(email.text, template).toContain("Host's location");
      expect(email.text, template).not.toMatch(/Delivery|Penghantaran/);
      expect(email.text, template).not.toContain('KLIA');
    }
  });

  it('gives the host of a paid booking the address, but not the admin', () => {
    expect(render('host_booking_paid', booking(), 'en').text).toContain(ADDRESS);
    const admin = render('admin_booking_paid', booking(), 'ms');
    expect(admin.html + admin.text).not.toContain('Jalan Rahsia');
    expect(admin.text).toContain('19 km');
    expect(admin.text).toContain('Penghantaran dan pengambilan / Delivery and collection: RM104');
  });

  it.each([
    ['ms', 'Jumpa di Pintu 3, Aras 1.'],
    ['en', 'Meet at Door 3, Level 1.'],
  ] as const)('tells a renter picking up at KLIA where to meet when the car is ready (%s)', (locale, meeting) => {
    expect(render('ready_for_pickup', booking(), locale).text).toContain(meeting);
    expect(render('ready_for_pickup', booking({ pickup_place: 'host', flight_number: null, flight_arrives_at: null }), locale).text).not.toContain(meeting);
  });

  it.each(['ms', 'en'] as const)('tells the host of a changed flight the new number and landing time (%s)', (locale) => {
    expect(HOST_BOOKING_TEMPLATES.has('host_flight_changed')).toBe(true);
    const email = render('host_flight_changed', booking(), locale, { flight_number: 'AK52', flight_arrives_at: '2031-01-03T01:30:00Z', return_flight_number: '' });
    expect(email.subject).toContain('BCR-PLACE1');
    expect(email.text).toContain('AK52');
    // 01:30 UTC is 9:30 in Kuala Lumpur.
    expect(email.text).toMatch(/9:30/);
    expect(email.text).toContain('WXY 1234');
    expect(email.html + email.text).not.toMatch(/\{\w+\}|undefined/);
    expect(email.html + email.text).not.toContain('Jalan Rahsia');
  });
});
