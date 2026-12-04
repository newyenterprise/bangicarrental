import { AdminForm } from '@/components/admin/AdminForm';
import { Row, StatusTag } from '@/components/admin/ui';
import type { FormState } from '@/lib/admin/form';
import { BOOKING_STATUS } from '@/lib/admin/labels';
import { bookingStatusKey, requestState, timeLeft } from '@/lib/booking-state';
import type { Locale } from '@/lib/i18n/config';
import { formatDateTime } from '@/lib/time';
import type { Booking } from '@/lib/types';

type L = (ms: string, en: string) => string;

/**
 * Where a request-first booking stands, for the host of the car and for the admin: its state, when the answer is due
 * (with the time left while it is waiting), when the renter's payment window closes, and, while the request waits,
 * accept and decline. The action is the caller's (host or admin); the database checks who answers again.
 */
export function RequestPanel({
  booking,
  action,
  L,
  locale,
  testId,
}: {
  booking: Pick<Booking, 'id' | 'status' | 'approval_status' | 'payment_status' | 'host_respond_by' | 'pay_by'>;
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  L: L;
  locale: Locale;
  testId: string;
}) {
  const now = new Date();
  const state = requestState(booking, now);
  const left = (at: string) => {
    const t = timeLeft(at, now);
    return L(`${t.hours} jam ${t.minutes} minit lagi`, `${t.hours} h ${t.minutes} min left`);
  };
  return (
    <div data-testid={testId}>
      <dl>
        <Row label={L('Status permintaan', 'Request status')}>
          {state ? (
            <StatusTag status={bookingStatusKey(booking, now)} labels={BOOKING_STATUS} L={L} />
          ) : (
            <span className="tag tag-live">{L('Diterima dan dibayar', 'Accepted and paid')}</span>
          )}
        </Row>
        {booking.host_respond_by && (
          <Row label={L('Jawapan diperlukan sebelum', 'Answer needed by')}>
            {formatDateTime(booking.host_respond_by, locale)}
            {state === 'waiting' && (
              <span className="block text-sm font-semibold" data-testid={`${testId}-time-left`}>
                {left(booking.host_respond_by)}
              </span>
            )}
          </Row>
        )}
        {booking.pay_by && (
          <Row label={L('Penyewa perlu membayar sebelum', 'The renter must pay by')}>
            {formatDateTime(booking.pay_by, locale)}
            {state === 'accepted' && <span className="block text-sm">{left(booking.pay_by)}</span>}
          </Row>
        )}
      </dl>
      {state === 'waiting' && (
        <>
          <p className="my-3 text-sm text-muted">
            {L(
              'Penyewa belum dicaj. Jika anda terima, penyewa diberitahu dan perlu membayar dalam tempoh bayaran; tempahan disahkan selepas bayaran. Jika anda tolak, tarikhnya dilepaskan serta-merta.',
              'The renter has not been charged. If you accept, the renter is told and must pay within the payment window; the booking is confirmed once paid. If you decline, the dates are released at once.',
            )}
          </p>
          <div className="flex flex-wrap gap-3">
            <AdminForm
              action={action}
              hidden={{ booking_id: booking.id, answer: 'accept', form_id: `${testId}-accept-` }}
              fields={[]}
              compact
              submitLabel={L('Terima permintaan', 'Accept request')}
              confirm={L(
                'Terima permintaan ini? Penyewa diberitahu dan perlu membayar sebelum tempoh bayaran tamat.',
                'Accept this request? The renter is told and must pay before the payment window closes.',
              )}
            />
            <AdminForm
              action={action}
              hidden={{ booking_id: booking.id, answer: 'decline', form_id: `${testId}-decline-` }}
              fields={[]}
              compact
              danger
              submitLabel={L('Tolak permintaan', 'Decline request')}
              confirm={L('Tolak permintaan ini? Tarikhnya dilepaskan dan penyewa diberitahu.', 'Decline this request? Its dates are released and the renter is told.')}
            />
          </div>
        </>
      )}
    </div>
  );
}
