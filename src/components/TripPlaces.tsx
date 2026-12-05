import { Row } from '@/components/admin/ui';
import type { Locale } from '@/lib/i18n/config';
import { formatRM } from '@/lib/money';
import { formatDateTime } from '@/lib/time';
import { placeLabel, type PlaceKind } from '@/lib/trip-rules';
import type { HostBooking } from '@/lib/types';

type L = (ms: string, en: string) => string;

type TripFields = Pick<
  HostBooking,
  | 'pickup_place'
  | 'return_place'
  | 'pickup_address'
  | 'return_address'
  | 'pickup_distance_m'
  | 'return_distance_m'
  | 'pickup_fee_sen'
  | 'return_fee_sen'
  | 'flight_number'
  | 'flight_arrives_at'
  | 'return_flight_number'
>;

const isKlia = (place: PlaceKind) => place === 'klia_t1' || place === 'klia_t2';

/**
 * Where the car is handed over each way, for the host of the car and for the admin: the place, an address leg's road
 * distance, the fee of each direction, and the flights of a KLIA leg. The renter's address is shown as the caller
 * gives it: the host_bookings view gives it to the host only once the booking is confirmed, the admin always has it.
 * A booking made before places existed reads as the host's location both ways, with no fee.
 */
export function TripPlaces({ trip, L, locale }: { trip: TripFields; L: L; locale: Locale }) {
  const leg = (dir: 'pickup' | 'return') => {
    const place: PlaceKind = (dir === 'pickup' ? trip.pickup_place : trip.return_place) ?? 'host';
    const address = dir === 'pickup' ? trip.pickup_address : trip.return_address;
    const distance = dir === 'pickup' ? trip.pickup_distance_m : trip.return_distance_m;
    const fee = (dir === 'pickup' ? trip.pickup_fee_sen : trip.return_fee_sen) ?? 0;
    const name =
      place === 'address'
        ? address || L('Alamat penyewa (dipaparkan selepas tempahan disahkan)', 'Renter’s address (shown once the booking is confirmed)')
        : placeLabel({ place }, locale);
    const details = [
      place === 'address' && typeof distance === 'number' ? L(`${Math.ceil(distance / 1000)} km melalui jalan raya`, `${Math.ceil(distance / 1000)} km by road`) : '',
      fee > 0 ? L(`Caj ${formatRM(fee)}`, `Fee ${formatRM(fee)}`) : '',
    ].filter(Boolean);
    return (
      <Row label={dir === 'pickup' ? L('Tempat ambil', 'Pickup place') : L('Tempat pulang', 'Return place')}>
        <span data-testid={`trip-${dir}-place`}>
          <span className="block whitespace-pre-line">{name}</span>
          {details.length > 0 && <span className="block text-sm text-muted">{details.join(' · ')}</span>}
        </span>
      </Row>
    );
  };
  const pickupPlace: PlaceKind = trip.pickup_place ?? 'host';
  const returnPlace: PlaceKind = trip.return_place ?? 'host';

  return (
    <dl>
      {leg('pickup')}
      {isKlia(pickupPlace) && (
        <Row label={L('Penerbangan tiba', 'Arriving flight')}>
          <span data-testid="trip-arriving-flight">
            {trip.flight_number || '-'}
            {trip.flight_arrives_at && <span className="block text-sm text-muted">{L('Mendarat', 'Lands')} {formatDateTime(trip.flight_arrives_at, locale)}</span>}
          </span>
        </Row>
      )}
      {leg('return')}
      {isKlia(returnPlace) && trip.return_flight_number && <Row label={L('Penerbangan berlepas', 'Departing flight')}>{trip.return_flight_number}</Row>}
    </dl>
  );
}
