'use client';

import { useState } from 'react';
import { fmt } from '@/lib/i18n/config';
import { useI18n } from '@/lib/i18n/client';
import { formatRM } from '@/lib/money';
import type { PlaceKind } from '@/lib/trip-rules';
import { AddressSearch } from './AddressSearch';

/** What the car offers now, each value held to the owner's cap. No location of the car is ever sent here. */
export type OfferedPlaces = { klia: boolean; address: boolean; kliaFeeSen: number; baseFeeSen: number; perKmSen: number; maxKm: number };

/** The places as the page has them now: the query values, and for an address leg what the server found for it. */
export type ChosenPlaces = {
  pickup: PlaceKind;
  return: PlaceKind;
  pickupPlaceId?: string;
  returnPlaceId?: string;
  flightNumber?: string;
  flightArrivesAt?: string;
  returnFlightNumber?: string;
  /** The renter's own picked address and its road distance, shown back to them. */
  pickupAddress?: { address: string; km: number };
  returnAddress?: { address: string; km: number };
};

/**
 * Where the car is picked up and returned. A plain GET form to the book page: choosing a place sends it at once (and
 * "Update price" sends typed flight details), so the price shown is always the server's quote for the places in the
 * address. Only the places the car offers, and the agreement allows, are listed; the host's location always is.
 */
export function PlacePicker({ car, from, to, offered, chosen }: { car: string; from: string; to: string; offered: OfferedPlaces; chosen: ChosenPlaces }) {
  const { d } = useI18n();
  // An address already priced shows as text until the renter asks to change it.
  const [changing, setChanging] = useState<{ pickup: boolean; return: boolean }>({ pickup: false, return: false });

  const kinds: PlaceKind[] = ['host', ...(offered.klia ? (['klia_t1', 'klia_t2'] as const) : []), ...(offered.address ? (['address'] as const) : [])];
  const label = (kind: PlaceKind) => {
    switch (kind) {
      case 'host':
        return d.book.placeHost;
      case 'klia_t1':
        return fmt(d.book.placeKliaT1, { amount: formatRM(offered.kliaFeeSen) });
      case 'klia_t2':
        return fmt(d.book.placeKliaT2, { amount: formatRM(offered.kliaFeeSen) });
      case 'address':
        return fmt(d.book.placeAddress, { base: formatRM(offered.baseFeeSen), perKm: formatRM(offered.perKmSen), km: offered.maxKm });
    }
  };
  const isKlia = (kind: PlaceKind) => kind === 'klia_t1' || kind === 'klia_t2';

  const direction = (dir: 'pickup' | 'return') => {
    const current = chosen[dir];
    const placeId = dir === 'pickup' ? chosen.pickupPlaceId : chosen.returnPlaceId;
    const found = dir === 'pickup' ? chosen.pickupAddress : chosen.returnAddress;
    const pidName = dir === 'pickup' ? 'pickup_pid' : 'return_pid';
    return (
      <fieldset className="mt-4" data-testid={`${dir}-place`}>
        <legend className="font-bold">{dir === 'pickup' ? d.book.pickupPlace : d.book.returnPlace}</legend>
        <div className="mt-1 space-y-1">
          {kinds.map((kind) => (
            <label key={kind} className="flex min-h-11 cursor-pointer items-center gap-3">
              <input
                type="radio"
                name={dir}
                value={kind}
                defaultChecked={current === kind}
                className="h-5 w-5 shrink-0 accent-[#195642]"
                onChange={(e) => e.currentTarget.form?.requestSubmit()}
              />
              <span className="text-sm">{label(kind)}</span>
            </label>
          ))}
        </div>

        {/* A picked place is always posted again, priced or not (the other direction may still be pending, or
            refused), until the renter picks another one: the search starts from it too. */}
        {current === 'address' &&
          (placeId && !changing[dir] ? (
            <div className="mt-2 rounded-xl bg-mist px-3 py-2 text-sm">
              <input type="hidden" name={pidName} value={placeId} />
              <p data-testid={`${dir}-address`}>{found ? fmt(d.book.addressChosen, { address: found.address, km: found.km }) : d.book.addressPicked}</p>
              <button type="button" className="btn-plain -ml-2 text-sm underline" onClick={() => setChanging((c) => ({ ...c, [dir]: true }))}>
                {d.book.addressChange}
              </button>
            </div>
          ) : (
            <AddressSearch name={pidName} label={d.book.addressLabel} placeId={placeId} />
          ))}

        {dir === 'pickup' && isKlia(current) && (
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <label>
              <span className="field-label">{d.book.flightNumber}</span>
              <input name="flight" defaultValue={chosen.flightNumber ?? ''} className="field-input uppercase" maxLength={12} autoComplete="off" aria-describedby="flight-hint" />
              <span id="flight-hint" className="field-hint">{d.book.flightHint}</span>
            </label>
            <label>
              <span className="field-label">{d.book.flightArrives}</span>
              <input name="arrives" type="datetime-local" step={300} defaultValue={chosen.flightArrivesAt ?? ''} className="field-input" aria-describedby="arrives-hint" />
              <span id="arrives-hint" className="field-hint">{d.book.flightArrivesHint}</span>
            </label>
          </div>
        )}
        {dir === 'return' && isKlia(current) && (
          <label className="mt-2 block">
            <span className="field-label">{d.book.returnFlight}</span>
            <input name="return_flight" defaultValue={chosen.returnFlightNumber ?? ''} className="field-input uppercase" maxLength={12} autoComplete="off" />
          </label>
        )}
      </fieldset>
    );
  };

  const typed = isKlia(chosen.pickup) || isKlia(chosen.return);
  return (
    <form action="/book" method="get" data-testid="place-picker">
      <input type="hidden" name="car" value={car} />
      <input type="hidden" name="from" value={from} />
      <input type="hidden" name="to" value={to} />
      {direction('pickup')}
      {direction('return')}
      {/* Without JavaScript the radios do not send themselves; with KLIA the flight details are sent with this. */}
      {!typed && (
        <noscript>
          <button type="submit" className="btn btn-secondary mt-4">{d.book.updatePlaces}</button>
        </noscript>
      )}
      {typed && (
        <button type="submit" className="btn btn-secondary mt-4" data-testid="update-places">
          {d.book.updatePlaces}
        </button>
      )}
    </form>
  );
}
