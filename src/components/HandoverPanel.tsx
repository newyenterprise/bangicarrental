import { AdminForm } from '@/components/admin/AdminForm';
import { FileUpload } from '@/components/admin/FileUpload';
import { Disclosure, Empty, Row } from '@/components/admin/ui';
import type { Field, FormState } from '@/lib/admin/form';
import { FUEL_OPTIONS } from '@/lib/admin/labels';
import { MIN_HANDOVER_PHOTOS, type HandoverKind } from '@/lib/handover-rules';
import type { Locale } from '@/lib/i18n/config';
import { formatDateTime } from '@/lib/time';
import type { Handover, RentalStatus } from '@/lib/types';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
type L = (ms: string, en: string) => string;

/**
 * Pickup and return, in two steps each: save the readings (odometer, fuel, notes; a return can be marked as
 * having a problem), add condition photos, then confirm. Shared by the admin and the host booking pages; each
 * passes its own server actions, which check who is acting.
 */
export function HandoverPanel({
  bookingId,
  bookingConfirmed,
  rentalStatus,
  canStartPickup,
  handovers,
  photos,
  refusal,
  problemNote,
  actions,
  recordedBy,
  L,
  locale,
}: {
  bookingId: string;
  bookingConfirmed: boolean;
  rentalStatus: RentalStatus;
  /** The pickup form is offered only once the booking is ready; confirming checks everything again. */
  canStartPickup: boolean;
  handovers: Handover[];
  photos: { id: string; handover_id: string }[];
  refusal: { at: string; note: string | null } | null;
  /** The latest problem note of the return (from handover_notes, which only admins and the car's host read). */
  problemNote: string | null;
  /** refuse is left out where "cannot hand over" is not offered. */
  actions: { save: Action; confirm: Action; refuse?: Action };
  /** Who recorded a handover, when the page may show it. */
  recordedBy?: (userId: string | null) => string;
  L: L;
  locale: Locale;
}) {
  const hidden = (form: string, kind?: HandoverKind) => ({ booking_id: bookingId, form_id: `${form}-`, ...(kind ? { kind } : {}) });
  const fuel = (n: number | null) => (n == null ? '-' : `${n}/8`);
  const readingFields = (kind: HandoverKind, record?: Handover): Field[] => [
    { name: 'mileage_km', label: L('Odometer (km)', 'Odometer (km)'), type: 'number', required: true, min: 0, inputMode: 'numeric', defaultValue: record?.mileage_km != null ? String(record.mileage_km) : undefined },
    { name: 'fuel_eighths', label: L('Paras bahan api', 'Fuel level'), type: 'select', required: true, options: FUEL_OPTIONS, defaultValue: String(record?.fuel_eighths ?? 8) },
    { name: 'notes', label: L('Nota keadaan (calar, kebersihan…)', 'Condition notes (scratches, cleanliness…)'), type: 'textarea', defaultValue: record?.notes },
    ...(kind === 'return'
      ? ([
          { name: 'problem', label: L('Ada masalah (kerosakan, bahan api, lewat…)', 'There is a problem (damage, fuel, late…)'), type: 'checkbox', defaultValue: record?.problem ? 'on' : undefined },
          { name: 'problem_note', label: L('Terangkan masalah', 'Describe the problem'), type: 'textarea', defaultValue: record?.problem ? (problemNote ?? undefined) : undefined },
        ] satisfies Field[])
      : []),
  ];

  const kinds = [
    { kind: 'pickup' as const, title: L('Ambil kereta', 'Pickup'), allowed: rentalStatus === 'not_started' && canStartPickup },
    { kind: 'return' as const, title: L('Pulang kereta', 'Return'), allowed: rentalStatus === 'picked_up' },
  ];

  return (
    <>
      {refusal && (
        <div role="note" className="notice notice-danger text-sm" data-testid="handover-refused">
          <strong>{L('Kereta tidak dapat diserahkan', 'The car could not be handed over')}</strong> · {formatDateTime(refusal.at, locale)}
          {refusal.note && <p className="mt-1 whitespace-pre-line">{refusal.note}</p>}
          <p className="mt-1">{L('Admin memutuskan langkah seterusnya. Tempahan tidak dibatalkan secara automatik.', 'The admin decides what happens next. The booking is not cancelled automatically.')}</p>
        </div>
      )}

      {kinds.map(({ kind, title, allowed }) => {
        const record = handovers.find((h) => h.kind === kind);
        const mine = record ? photos.filter((p) => p.handover_id === record.id) : [];
        return (
          <div key={kind} id={`handover-${kind}`} className="mt-4">
            <h3 className="font-bold">{title}</h3>
            {record ? (
              <>
                <dl className="text-sm">
                  <Row label={L('Status', 'Status')}>
                    <span data-testid={`handover-${kind}-status`}>
                      {record.completed_at ? (
                        <span className="tag tag-live">{L('Disahkan', 'Confirmed')} · {formatDateTime(record.completed_at, locale)}</span>
                      ) : (
                        <span className="tag tag-warn">{L('Belum disahkan', 'Not confirmed yet')}</span>
                      )}
                    </span>
                  </Row>
                  <Row label={L('Odometer', 'Odometer')}>{record.mileage_km?.toLocaleString('en-MY') ?? '-'} km</Row>
                  <Row label={L('Bahan api', 'Fuel')}>{fuel(record.fuel_eighths)}</Row>
                  <Row label={L('Nota', 'Notes')}>{record.notes || '-'}</Row>
                  {kind === 'return' && (
                    <Row label={L('Masalah', 'Problem')}>{record.problem ? <span className="whitespace-pre-line">{L('Ya', 'Yes')}: {problemNote ?? ''}</span> : L('Tiada', 'None')}</Row>
                  )}
                  <Row label={L('Direkod', 'Recorded')}>
                    {recordedBy ? `${recordedBy(record.recorded_by)} · ` : ''}
                    {formatDateTime(record.recorded_at, locale)}
                  </Row>
                </dl>

                <p className="mt-3 text-sm font-bold">
                  {L('Gambar keadaan', 'Condition photos')} ({mine.length}
                  {record.completed_at ? '' : ` / ${MIN_HANDOVER_PHOTOS}`})
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {mine.map((p, index) => (
                    <a key={p.id} href={`/api/handover-photos/${p.id}`} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm" data-testid={`handover-${kind}-photo`}>
                      {L('Gambar', 'Photo')} {index + 1} ↗
                    </a>
                  ))}
                  <FileUpload
                    url="/api/handover-photos"
                    fields={{ handover_id: record.id }}
                    label={L('+ Gambar keadaan', '+ Condition photo')}
                    accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                    multiple
                    capture
                  />
                </div>

                {!record.completed_at && (
                  <div className="mt-3">
                    {mine.length < MIN_HANDOVER_PHOTOS && (
                      <p className="field-hint mb-2">
                        {L(`Perlu sekurang-kurangnya ${MIN_HANDOVER_PHOTOS} gambar sebelum mengesahkan.`, `At least ${MIN_HANDOVER_PHOTOS} photos are needed before confirming.`)}
                      </p>
                    )}
                    <AdminForm
                      action={actions.confirm}
                      hidden={hidden(`${kind}-confirm`, kind)}
                      fields={[]}
                      submitLabel={kind === 'pickup' ? L('Sahkan ambil kereta', 'Confirm pickup') : L('Sahkan pemulangan', 'Confirm return')}
                      confirm={kind === 'pickup' ? L('Sahkan kunci diserahkan kepada penyewa?', 'Confirm the keys were handed to the renter?') : L('Sahkan kereta telah dipulangkan?', 'Confirm the car has been returned?')}
                    />
                  </div>
                )}

                <Disclosure summary={L('Betulkan bacaan', 'Correct the readings')}>
                  <AdminForm
                    action={actions.save}
                    hidden={hidden(`${kind}-edit`, kind)}
                    compact
                    secondary
                    submitLabel={L('Simpan pembetulan', 'Save correction')}
                    fields={readingFields(kind, record)}
                  />
                </Disclosure>
              </>
            ) : allowed ? (
              <AdminForm
                action={actions.save}
                hidden={hidden(kind, kind)}
                submitLabel={kind === 'pickup' ? L('Simpan bacaan ambil', 'Save pickup readings') : L('Simpan bacaan pulang', 'Save return readings')}
                fields={readingFields(kind)}
              />
            ) : (
              <Empty>
                {kind === 'pickup'
                  ? L('Boleh direkod apabila tempahan sedia untuk diambil.', 'Can be recorded once the booking is ready for pickup.')
                  : L('Boleh direkod selepas pengambilan disahkan.', 'Can be recorded after the pickup is confirmed.')}
              </Empty>
            )}
          </div>
        );
      })}

      {actions.refuse && !refusal && bookingConfirmed && rentalStatus === 'not_started' && (
        <Disclosure summary={L('Tidak dapat serahkan kereta', 'Cannot hand over the car')}>
          <p className="field-hint mb-3">
            {L(
              'Contohnya, lesen penyewa tidak sepadan atau penyewa tidak datang. Admin dimaklumkan dan memutuskan langkah seterusnya.',
              "For example, the renter's licence does not match or the renter did not come. The admin is told and decides what happens next.",
            )}
          </p>
          <AdminForm
            action={actions.refuse}
            hidden={hidden('refuse')}
            compact
            danger
            submitLabel={L('Rekod tidak dapat diserahkan', 'Record that it cannot be handed over')}
            confirm={L('Rekod bahawa kereta tidak dapat diserahkan? Ini hanya boleh dibuat sekali.', 'Record that the car cannot be handed over? This can only be done once.')}
            fields={[{ name: 'note', label: L('Sebab', 'Reason'), type: 'textarea', required: true }]}
          />
        </Disclosure>
      )}
    </>
  );
}
