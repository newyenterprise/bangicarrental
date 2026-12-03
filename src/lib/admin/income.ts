import 'server-only';
import { createServiceClient } from '../supabase/server';
import { klDateKey, klDayStart } from '../time';

/** The Kuala Lumpur calendar month that contains `now`: from its first moment up to (not including) the next month's. */
export function klMonthRange(now: Date): { from: Date; to: Date } {
  const [year, month] = klDateKey(now).split('-').map(Number);
  const key = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}-01`;
  return { from: klDayStart(key(year, month)), to: klDayStart(month === 12 ? key(year + 1, 1) : key(year, month + 1)) };
}

/** What the platform earned on bookings: the service fee plus the commission (the business's own car has no commission). */
export function platformIncomeSen(bookings: { service_fee_sen: number; commission_sen: number }[]): number {
  return bookings.reduce((sum, b) => sum + b.service_fee_sen + b.commission_sen, 0);
}

type Joined<T> = T | T[] | null;
type ReturnRow = { bookings: Joined<{ service_fee_sen: number; commission_sen: number; rental_status: string }> };
const PAGE = 1000;

/**
 * Platform income this month: the service fee and the commission of the bookings whose rental was returned in the
 * month (the return handover was confirmed in it), counted in Kuala Lumpur time.
 */
export async function platformIncomeThisMonth(now = new Date()): Promise<{ incomeSen: number; bookings: number }> {
  const { from, to } = klMonthRange(now);
  const db = createServiceClient();
  const rows: { service_fee_sen: number; commission_sen: number }[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await db
      .from('handovers')
      .select('id, bookings!inner(service_fee_sen, commission_sen, rental_status)')
      .eq('kind', 'return')
      .eq('bookings.rental_status', 'returned')
      .gte('completed_at', from.toISOString())
      .lt('completed_at', to.toISOString())
      .order('id')
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error('Could not load the returned bookings');
    for (const row of (data ?? []) as unknown as ReturnRow[]) {
      const booking = Array.isArray(row.bookings) ? row.bookings[0] : row.bookings;
      if (booking) rows.push(booking);
    }
    if ((data ?? []).length < PAGE) break;
  }
  return { incomeSen: platformIncomeSen(rows), bookings: rows.length };
}
