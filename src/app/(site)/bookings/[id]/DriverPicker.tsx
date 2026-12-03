'use client';

import { useState, useTransition } from 'react';
import { DriverStatusTag } from '@/components/renter/StatusTags';
import { fmt } from '@/lib/i18n/config';
import { useI18n } from '@/lib/i18n/client';
import type { DriverStatus } from '@/lib/types';
import { setBookingDrivers } from './actions';

export type PickerDriver = { id: string; name: string; isSelf: boolean; status: DriverStatus };

/**
 * Ticks which of the account's drivers drive on this booking. The account holder
 * is always included and cannot be unticked; at most `max` drivers in total.
 * The server checks all of this again.
 */
export function DriverPicker({ bookingId, drivers, selected, max }: { bookingId: string; drivers: PickerDriver[]; selected: string[]; max: number }) {
  const { d } = useI18n();
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set([...drivers.filter((x) => x.isSelf).map((x) => x.id), ...selected.filter((id) => drivers.some((x) => x.id === id))]),
  );
  const [pending, startTransition] = useTransition();
  const full = chosen.size >= max;

  const toggle = (id: string, on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <form
      action={() =>
        startTransition(async () => {
          await setBookingDrivers(bookingId, [...chosen]);
        })
      }
      className="mt-4 rounded-xl border border-line-soft p-3"
      aria-labelledby="choose-drivers-title"
    >
      <h3 id="choose-drivers-title" className="font-bold">{d.bookings.chooseDrivers}</h3>
      <p className="field-hint">{fmt(d.bookings.chooseDriversNote, { max })}</p>
      <ul className="mt-2">
        {drivers.map((driver) => {
          const checked = chosen.has(driver.id);
          return (
            <li key={driver.id} className="row-line last:border-b-0">
              <label className="flex min-h-11 flex-1 cursor-pointer items-center gap-3">
                <input
                  type="checkbox"
                  name="driver_id"
                  value={driver.id}
                  className="h-5 w-5 shrink-0 accent-[#195642]"
                  checked={checked}
                  disabled={driver.isSelf || pending || (!checked && full)}
                  onChange={(event) => toggle(driver.id, event.target.checked)}
                />
                <span>
                  {driver.name || d.driver.noName}
                  {driver.isSelf && <span className="block text-sm text-muted">{d.bookings.you}</span>}
                </span>
              </label>
              <DriverStatusTag status={driver.status} d={d} />
            </li>
          );
        })}
      </ul>
      <button type="submit" className="btn btn-secondary mt-3 w-full sm:w-auto" disabled={pending}>
        {pending ? d.common.saving : d.bookings.saveDrivers}
      </button>
    </form>
  );
}
