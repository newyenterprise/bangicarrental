import type { Metadata } from 'next';
import Link from 'next/link';
import { AdminForm } from '@/components/admin/AdminForm';
import { Section } from '@/components/admin/ui';
import { BLOCK_REASON } from '@/lib/admin/labels';
import { requireHost } from '@/lib/host/auth';
import { listHostBookings, listHostVehicles } from '@/lib/host/data';
import { getCarModels } from '@/lib/host/listings';
import { getLocale, pick } from '@/lib/i18n/server';
import { createUserClient } from '@/lib/supabase/server';
import { formatDateTime, klDateKey, klDayStart, toKlLocal } from '@/lib/time';
import { parseRange } from '@/lib/types';
import { createHostBlockAction, removeHostBlockAction } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Kalendar', 'Calendar') };
}

type Entry = { id: string; vehicle_id: string; kind: 'hold' | 'booking' | 'block'; start: Date; end: Date; reason: string | null; note: string; booking_id: string | null };

const COLOURS: Record<Entry['kind'], string> = { booking: 'bg-live text-live-ink', hold: 'bg-warn-soft text-warn-ink', block: 'bg-chip text-ink' };

/**
 * The host's own cars by month: bookings (reference and dates only), checkout holds and blocks. Read as the
 * host, so row level security limits the cars and dates to theirs. Blocks can be added and removed here.
 */
export default async function HostCalendarPage({ searchParams }: PageProps<'/host/calendar'>) {
  await requireHost('/host/calendar');
  const params = await searchParams;
  const locale = await getLocale();
  const L = pick(locale);

  const todayKey = klDateKey(new Date());
  const month = typeof params.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.month) ? params.month : todayKey.slice(0, 7);
  const [year, monthIndex] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  const shift = (delta: number) => {
    const d = new Date(Date.UTC(year, monthIndex - 1 + delta, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const monthStart = klDayStart(`${month}-01`);
  const monthEnd = klDayStart(`${shift(1)}-01`);
  const monthLabel = new Intl.DateTimeFormat(locale === 'en' ? 'en-MY' : 'ms-MY', { month: 'long', year: 'numeric', timeZone: 'Asia/Kuala_Lumpur' }).format(new Date(monthStart.getTime() + 43_200_000));
  const firstWeekday = (new Date(Date.UTC(year, monthIndex - 1, 1)).getUTCDay() + 6) % 7;
  const weekdays = locale === 'en' ? ['M', 'T', 'W', 'T', 'F', 'S', 'S'] : ['I', 'S', 'R', 'K', 'J', 'S', 'A'];

  const supabase = await createUserClient();
  const [cars, models, bookings, { data: occupancyRows, error }] = await Promise.all([
    listHostVehicles(),
    getCarModels(),
    listHostBookings(),
    supabase
      .from('occupancy')
      .select('id, vehicle_id, kind, period, reason, note, booking_id')
      .overlaps('period', `[${monthStart.toISOString()},${monthEnd.toISOString()})`),
  ]);
  if (error) throw new Error('Could not load the calendar');
  const reference = new Map(bookings.map((b) => [b.id, b.reference]));
  const entries: Entry[] = (occupancyRows ?? [])
    .map((row) => {
      const range = parseRange(row.period as string);
      return { id: row.id, vehicle_id: row.vehicle_id, kind: row.kind, start: range.start, end: range.end, reason: row.reason, note: row.note, booking_id: row.booking_id } as Entry;
    })
    .sort((a, b) => a.start.getTime() - b.start.getTime());

  const carName = (car: (typeof cars)[number]) => {
    const model = models.find((m) => m.id === car.model_id)?.name ?? '';
    return car.registration_no ? `${model} · ${car.registration_no}` : model;
  };
  const carOptions = cars.map((car) => ({ value: car.id, label: carName(car) }));
  const defaultStart = toKlLocal(new Date(klDayStart(todayKey).getTime() + 34 * 3600_000));
  const defaultEnd = toKlLocal(new Date(klDayStart(todayKey).getTime() + 58 * 3600_000));
  const ref = (e: Entry) => (e.booking_id ? (reference.get(e.booking_id) ?? '') : '');
  const describe = (e: Entry) =>
    e.kind === 'block' ? `${L('Sekatan', 'Block')} · ${e.reason ? L(...BLOCK_REASON[e.reason]) : '-'}` : e.kind === 'hold' ? `${L('Tahanan bayaran', 'Checkout hold')} · ${ref(e)}` : ref(e);

  return (
    <>
      <h1 className="h-display text-3xl">{L('Kalendar', 'Calendar')}</h1>
      <nav className="flex items-center justify-between gap-2" aria-label={L('Bulan', 'Month')}>
        <Link href={`/host/calendar?month=${shift(-1)}`} className="btn btn-secondary btn-sm" aria-label={L('Bulan sebelum', 'Previous month')}>←</Link>
        <strong className="text-lg capitalize">{monthLabel}</strong>
        <Link href={`/host/calendar?month=${shift(1)}`} className="btn btn-secondary btn-sm" aria-label={L('Bulan seterusnya', 'Next month')}>→</Link>
      </nav>
      <p className="flex flex-wrap gap-2 text-xs">
        <span className="tag tag-live">{L('Tempahan', 'Booking')}</span>
        <span className="tag tag-warn">{L('Tahanan bayaran', 'Checkout hold')}</span>
        <span className="tag">{L('Sekatan', 'Block')}</span>
        <span className="self-center text-muted">{L('Termasuk masa persediaan selepas pemulangan.', 'Includes preparation time after each return.')}</span>
      </p>

      {cars.length === 0 && <p className="py-2 text-sm text-muted">{L('Belum ada kereta.', 'No cars yet.')}</p>}
      {cars.map((car) => {
        const mine = entries.filter((e) => e.vehicle_id === car.id);
        return (
          <Section key={car.id} id={`car-${car.id}`} title={carName(car)}>
            <div className="grid grid-cols-7 gap-1 text-center text-sm" role="grid" aria-label={monthLabel}>
              {weekdays.map((day, index) => (
                <span key={index} className="py-1 text-xs font-bold text-muted" aria-hidden>{day}</span>
              ))}
              {Array.from({ length: firstWeekday }, (_, index) => (
                <span key={`pad-${index}`} />
              ))}
              {Array.from({ length: daysInMonth }, (_, index) => {
                const key = `${month}-${String(index + 1).padStart(2, '0')}`;
                const dayStart = klDayStart(key);
                const dayEnd = new Date(dayStart.getTime() + 86_400_000);
                const hits = mine.filter((e) => e.start < dayEnd && e.end > dayStart);
                const kind = hits.find((e) => e.kind === 'booking')?.kind ?? hits[0]?.kind;
                return (
                  <span
                    key={key}
                    role="gridcell"
                    className={`grid min-h-10 place-items-center rounded-lg ${kind ? COLOURS[kind] : 'bg-white'} ${key === todayKey ? 'ring-2 ring-amber' : 'border border-line-soft'} ${kind ? 'font-bold' : ''}`}
                    title={hits.map(describe).join(' | ') || L('Kosong', 'Free')}
                  >
                    {index + 1}
                    <span className="sr-only">: {hits.length ? hits.map(describe).join(', ') : L('kosong', 'free')}</span>
                  </span>
                );
              })}
            </div>

            <ul className="mt-3">
              {mine.length === 0 && <li className="py-2 text-sm text-muted">{L('Tiada tempahan atau sekatan bulan ini.', 'No bookings or blocks this month.')}</li>}
              {mine.map((e) => (
                <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft py-3 text-sm last:border-b-0" data-testid={`host-calendar-${e.kind}`}>
                  <span>
                    <span className={`tag ${e.kind === 'booking' ? 'tag-live' : e.kind === 'hold' ? 'tag-warn' : ''}`}>{e.kind === 'booking' ? L('Tempahan', 'Booking') : e.kind === 'hold' ? L('Tahanan', 'Hold') : L('Sekatan', 'Block')}</span>{' '}
                    {e.kind === 'booking' && e.booking_id ? (
                      <Link href={`/host/bookings/${e.booking_id}`} className="font-bold underline">{ref(e)}</Link>
                    ) : e.kind === 'block' ? (
                      <strong>{e.reason ? L(...BLOCK_REASON[e.reason]) : '-'}{e.note ? ` · ${e.note}` : ''}</strong>
                    ) : (
                      <strong>{ref(e)}</strong>
                    )}
                    <span className="block text-muted">{formatDateTime(e.start, locale)} → {formatDateTime(e.end, locale)}</span>
                  </span>
                  {e.kind === 'block' && (
                    <AdminForm
                      action={removeHostBlockAction}
                      hidden={{ occupancy_id: e.id, form_id: `unblock-${e.id}-` }}
                      fields={[]}
                      compact
                      secondary
                      submitLabel={L('Buang', 'Remove')}
                      confirm={L('Buang sekatan ini dan buka semula tarikhnya untuk tempahan?', 'Remove this block and reopen its dates for bookings?')}
                    />
                  )}
                </li>
              ))}
            </ul>
          </Section>
        );
      })}

      {carOptions.length > 0 && (
        <Section id="block" title={L('Sekat tarikh', 'Block dates')}>
          <p className="field-hint mb-3">{L('Untuk kegunaan sendiri atau penyelenggaraan. Tempahan sedia ada dipaparkan sebelum sekatan dibuat.', 'For your own use or maintenance. Existing bookings are shown before the block is made.')}</p>
          <AdminForm
            action={createHostBlockAction}
            hidden={{ form_id: 'block-' }}
            submitLabel={L('Semak dan sekat', 'Check and block')}
            fields={[
              { name: 'vehicle_id', label: L('Kereta', 'Car'), type: 'select', required: true, options: carOptions },
              { name: 'from', label: L('Dari', 'From'), type: 'datetime-local', required: true, defaultValue: defaultStart },
              { name: 'to', label: L('Hingga', 'Until'), type: 'datetime-local', required: true, defaultValue: defaultEnd },
              { name: 'reason', label: L('Sebab', 'Reason'), type: 'select', required: true, options: Object.entries(BLOCK_REASON).map(([value, label]) => ({ value, label: L(...label) })) },
              { name: 'note', label: L('Nota', 'Note') },
            ]}
          />
        </Section>
      )}
    </>
  );
}
