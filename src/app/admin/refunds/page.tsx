import Link from 'next/link';
import { AdminForm } from '@/components/admin/AdminForm';
import { Disclosure, Empty, PageTitle, Row, Section } from '@/components/admin/ui';
import { REFUND_PURPOSE } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime } from '@/lib/time';
import type { Booking, Payment, Refund } from '@/lib/types';
import { cancelRefundAction, completeRefundAction } from './actions';

type Joined<T> = T | T[] | null;
const one = <T,>(value: Joined<T>): T | null => (Array.isArray(value) ? (value[0] ?? null) : value);

type QueueRow = Pick<Refund, 'id' | 'purpose' | 'amount_sen' | 'reason' | 'created_at'> & {
  bookings: Joined<Pick<Booking, 'id' | 'reference' | 'customer_name' | 'customer_email' | 'customer_phone' | 'renter_id' | 'deposit_hold'>>;
  payments: Joined<Pick<Payment, 'provider'>>;
};

/**
 * Refunds of payments made through Billplz or by hand, waiting for the admin to make the bank transfer and
 * record its reference. The renter's bank account number is shown here and nowhere else in the admin area:
 * it is read only for the renters in this queue and is not in any email, log or the audit trail.
 */
export default async function AdminRefundsPage() {
  await requireAdmin('/admin/refunds');
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();

  // A card refund is made by Stripe itself and is never completed here.
  const { data } = await db
    .from('refunds')
    .select('id, purpose, amount_sen, reason, created_at, bookings!inner(id, reference, customer_name, customer_email, customer_phone, renter_id, deposit_hold), payments!inner(provider)')
    .eq('status', 'pending')
    .neq('payments.provider', 'stripe')
    .order('created_at');
  const queue = (data ?? []) as unknown as QueueRow[];

  const renterIds = [...new Set(queue.map((r) => one(r.bookings)?.renter_id).filter((id): id is string => !!id))];
  const { data: detailRows } = renterIds.length
    ? await db.from('renter_bank_details').select('user_id, bank_name, account_name, account_no').in('user_id', renterIds)
    : { data: [] };
  const details = new Map((detailRows ?? []).map((row) => [row.user_id as string, row]));

  // The last transfers recorded: a paid refund leaves the queue, so this is where the admin sees it went through.
  const { data: paidRows } = await db
    .from('refunds')
    .select('id, purpose, amount_sen, transfer_reference, completed_at, bookings!inner(id, reference, customer_name)')
    .eq('status', 'succeeded')
    .not('transfer_reference', 'is', null)
    .order('completed_at', { ascending: false })
    .limit(10);
  const paid = (paidRows ?? []) as unknown as (Pick<Refund, 'id' | 'purpose' | 'amount_sen' | 'transfer_reference' | 'completed_at'> & {
    bookings: Joined<Pick<Booking, 'id' | 'reference' | 'customer_name'>>;
  })[];

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Bayaran balik menunggu pindahan bank', 'Refunds waiting for a bank transfer')}>
        <span className="text-sm text-muted">{queue.length}</span>
      </PageTitle>
      <p className="field-hint">
        {L(
          'Bayaran melalui Billplz atau tunai tidak boleh dipulangkan secara automatik. Buat pindahan bank kepada penyewa mengikut butiran di bawah, kemudian rekodkan rujukan pindahan. Penyewa dimaklumkan melalui emel.',
          'A payment made through Billplz or in cash cannot be refunded automatically. Make the bank transfer to the renter using the details below, then record the transfer’s reference. The renter is told by email.',
        )}
      </p>
      {queue.length === 0 && (
        <Section title={L('Tiada bayaran balik menunggu', 'No refunds waiting')}>
          <Empty>{L('Semua bayaran balik pindahan bank telah dibayar.', 'Every refund by bank transfer has been paid.')}</Empty>
        </Section>
      )}
      {queue.map((refund) => {
        const booking = one(refund.bookings);
        if (!booking) return null;
        const bank = booking.renter_id ? (details.get(booking.renter_id) ?? null) : null;
        const provider = one(refund.payments)?.provider;
        // A deposit held back after its return was queued (for example a problem found later): check before paying it.
        const heldBack = refund.purpose === 'deposit' && booking.deposit_hold;
        return (
          <Section
            key={refund.id}
            id={`refund-${refund.id}`}
            title={`${booking.reference} · ${formatRM(refund.amount_sen)}`}
            aside={
              <span className="flex flex-wrap justify-end gap-1">
                {heldBack && (
                  <span className="tag tag-danger" data-testid="refund-deposit-held">
                    Deposit ditahan / Deposit on hold
                  </span>
                )}
                <span className="tag tag-warn">{L(...(REFUND_PURPOSE[refund.purpose] ?? REFUND_PURPOSE.rental))}</span>
              </span>
            }
          >
            <div data-testid={`refund-${refund.id}`}>
              <dl>
                <Row label={L('Tempahan', 'Booking')}>
                  <Link href={`/admin/bookings/${booking.id}#payment`} className="underline">{booking.reference}</Link>
                </Row>
                <Row label={L('Jumlah', 'Amount')}>{formatRM(refund.amount_sen)}</Row>
                <Row label={L('Untuk', 'For')}>{L(...(REFUND_PURPOSE[refund.purpose] ?? REFUND_PURPOSE.rental))}</Row>
                <Row label={L('Dibayar melalui', 'Paid through')}>{provider === 'billplz' ? 'Billplz' : L('Tunai / manual', 'Cash / manual')}</Row>
                <Row label={L('Diminta', 'Requested')}>{formatDateTime(refund.created_at, locale)}</Row>
                <Row label={L('Sebab', 'Reason')}>{refund.reason}</Row>
                <Row label={L('Penyewa', 'Renter')}>
                  {booking.customer_name}
                  <span className="block text-sm text-muted">{booking.customer_email}</span>
                  {booking.customer_phone && <span className="block text-sm text-muted">{booking.customer_phone}</span>}
                </Row>
              </dl>
              <div className="mt-3" data-testid="bank-details">
                <h3 className="font-bold">{L('Butiran bank penyewa', 'Renter’s bank details')}</h3>
                {bank ? (
                  <dl>
                    <Row label={L('Bank', 'Bank')}>{bank.bank_name}</Row>
                    <Row label={L('Nama pemegang akaun', 'Account holder')}>{bank.account_name}</Row>
                    <Row label={L('Nombor akaun', 'Account number')}>
                      <span className="font-mono break-all" data-testid="bank-account-no">{bank.account_no}</span>
                    </Row>
                  </dl>
                ) : booking.renter_id ? (
                  <p className="notice notice-warn mt-1 text-sm font-semibold" data-testid="bank-missing">
                    Belum diberikan / Not given yet
                  </p>
                ) : (
                  <p className="notice notice-warn mt-1 text-sm font-semibold" data-testid="bank-guest">
                    Tempahan tetamu: hubungi penyewa untuk butiran bank / Guest booking: contact the renter for bank details
                  </p>
                )}
              </div>
              <div className="mt-4">
                <AdminForm
                  action={completeRefundAction}
                  hidden={{ refund_id: refund.id, form_id: `complete-${refund.id}-` }}
                  submitLabel={L('Tandakan telah dibayar', 'Mark as paid')}
                  confirm={L(
                    'Pastikan pindahan bank telah dibuat. Penyewa akan dimaklumkan dan bayaran balik direkodkan sebagai selesai. Tindakan ini tidak boleh dibatalkan.',
                    'Make sure the bank transfer was made. The renter will be told and the refund recorded as done. This cannot be undone.',
                  )}
                  confirmFields={['reference']}
                  fields={[
                    {
                      name: 'reference',
                      label: L('Rujukan pindahan bank', 'Bank transfer reference'),
                      required: true,
                      hint: L('Rujukan daripada resit atau penyata bank. Ia dihantar kepada penyewa.', 'The reference from the transfer receipt or bank statement. It is sent to the renter.'),
                    },
                  ]}
                />
              </div>
              <Disclosure summary={L('Batalkan bayaran balik ini', 'Cancel this refund')}>
                <p className="field-hint mb-3">
                  {L(
                    'Untuk bayaran balik yang salah atau tidak lagi perlu. Ia disimpan sebagai dibatalkan dan tidak lagi dikira. Deposit yang tidak ditahan akan dijadualkan semula untuk dipulangkan; tahan deposit di halaman tempahan dahulu untuk menyimpannya.',
                    'For a refund that is wrong or no longer due. It is kept as cancelled and no longer counts. A deposit that is not held is scheduled to be returned again; hold the deposit on the booking page first to keep it.',
                  )}
                </p>
                <AdminForm
                  action={cancelRefundAction}
                  hidden={{ refund_id: refund.id, form_id: `cancel-${refund.id}-` }}
                  danger
                  compact
                  submitLabel={L('Batalkan bayaran balik', 'Cancel the refund')}
                  confirm={L('Batalkan bayaran balik ini? Ia tidak lagi menunggu pindahan bank.', 'Cancel this refund? It will no longer wait for a bank transfer.')}
                  confirmFields={['reason']}
                  fields={[{ name: 'reason', label: L('Sebab', 'Reason'), type: 'textarea', rows: 2, required: true }]}
                />
              </Disclosure>
            </div>
          </Section>
        );
      })}

      <Section id="paid" title={L('Dibayar baru-baru ini', 'Recently paid')}>
        {paid.length === 0 && <Empty>{L('Belum ada pindahan direkodkan.', 'No transfers recorded yet.')}</Empty>}
        {paid.map((refund) => {
          const booking = one(refund.bookings);
          return booking ? (
            <div key={refund.id} className="row-line text-sm" data-testid={`paid-${refund.id}`}>
              <span>
                <Link href={`/admin/bookings/${booking.id}#payment`} className="font-bold underline">{booking.reference}</Link> · {booking.customer_name}
                <span className="block text-muted">
                  {L(...(REFUND_PURPOSE[refund.purpose] ?? REFUND_PURPOSE.rental))} · {L('Rujukan pindahan', 'Transfer reference')}: {refund.transfer_reference}
                </span>
                {refund.completed_at && <span className="block text-xs text-muted">{formatDateTime(refund.completed_at, locale)}</span>}
              </span>
              <span>{formatRM(refund.amount_sen)}</span>
            </div>
          ) : null;
        })}
      </Section>
    </div>
  );
}
