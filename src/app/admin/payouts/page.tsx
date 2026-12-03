import Link from 'next/link';
import { AdminForm } from '@/components/admin/AdminForm';
import { Disclosure, Empty, PageTitle, Row, Section } from '@/components/admin/ui';
import { LEDGER_KIND } from '@/lib/admin/labels';
import { requireAdmin } from '@/lib/auth';
import { listPayable } from '@/lib/host/ledger';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { createServiceClient } from '@/lib/supabase/server';
import { formatDateTime } from '@/lib/time';
import type { Host, HostPayout, LedgerEntry } from '@/lib/types';
import { recordLedgerEntryAction, recordPayoutAction } from './actions';

type Joined<T> = T | T[] | null;
const one = <T,>(value: Joined<T>): T | null => (Array.isArray(value) ? (value[0] ?? null) : value);

type UnpaidEntry = Pick<LedgerEntry, 'id' | 'host_id' | 'kind' | 'amount_sen' | 'note' | 'created_at'> & { bookings: Joined<{ id: string; reference: string }> };
type PastPayout = Pick<HostPayout, 'id' | 'amount_sen' | 'reference' | 'note' | 'paid_at'> & { hosts: Joined<Pick<Host, 'id' | 'display_name' | 'legal_name'>> };

/**
 * What each community host is owed, and the bank transfers made to them. A payout is a transfer the admin makes
 * by hand, then records here with its reference. The hosts' bank account numbers are shown on this page and on
 * the host's application, and in no email, log or audit entry.
 */
export default async function AdminPayoutsPage() {
  await requireAdmin('/admin/payouts');
  const locale = await getLocale();
  const L = pick(locale);
  const db = createServiceClient();
  const payable = await listPayable();
  const hostName = (h: Pick<Host, 'display_name' | 'legal_name'>) => h.display_name || h.legal_name || '-';

  const [{ data: entryRows }, { data: payoutRows }, { data: hostRows }] = await Promise.all([
    payable.length
      ? db
          .from('host_ledger')
          .select('id, host_id, kind, amount_sen, note, created_at, bookings(id, reference)')
          .in('host_id', payable.map((p) => p.host.id))
          .is('payout_id', null)
          .lte('payable_at', new Date().toISOString())
          .order('created_at')
      : Promise.resolve({ data: [] }),
    db.from('host_payouts').select('id, amount_sen, reference, note, paid_at, hosts(id, display_name, legal_name)').order('paid_at', { ascending: false }).limit(20),
    db.from('hosts').select('id, display_name, legal_name').eq('is_business', false).in('status', ['approved', 'suspended']).order('display_name'),
  ]);
  const entries = (entryRows ?? []) as unknown as UnpaidEntry[];
  const payouts = (payoutRows ?? []) as unknown as PastPayout[];
  const hosts = (hostRows ?? []) as Pick<Host, 'id' | 'display_name' | 'legal_name'>[];

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageTitle title={L('Bayaran kepada hos', 'Host payouts')}>
        <span className="text-sm text-muted">{payable.length}</span>
      </PageTitle>
      <p className="field-hint">
        {L(
          'Hos komuniti memperoleh sewa tolak komisen bagi setiap tempahan yang dipulangkan. Buat pindahan bank kepada hos mengikut butiran di bawah, kemudian rekodkan rujukannya: semua catatan yang belum dibayar dimasukkan dalam bayaran itu dan hos dimaklumkan melalui emel.',
          'Community hosts earn the rental less the commission on every returned booking. Make the bank transfer to the host using the details below, then record its reference: every entry not yet paid goes into that payout and the host is emailed.',
        )}
      </p>

      {payable.length === 0 && (
        <Section title={L('Tiada bayaran perlu dibuat', 'Nothing to pay')}>
          <Empty>{L('Tiada hos yang perlu dibayar sekarang.', 'No host is owed anything now.')}</Empty>
        </Section>
      )}

      {payable.map(({ host, balanceSen, entries: count }) => {
        const own = entries.filter((e) => e.host_id === host.id);
        const hasBank = !!host.bank_account_no;
        return (
          <Section key={host.id} id={`host-${host.id}`} title={`${hostName(host)} · ${formatRM(balanceSen)}`} aside={host.status === 'suspended' ? <span className="tag tag-warn">{L('Digantung', 'Suspended')}</span> : undefined}>
            <div data-testid={`payable-${host.id}`}>
              <dl>
                <Row label={L('Hos', 'Host')}>
                  <Link href={`/admin/hosts/${host.id}`} className="underline">{hostName(host)}</Link>
                </Row>
                <Row label={L('Perlu dibayar', 'Owed now')}>
                  <span data-testid="payable-balance">{formatRM(balanceSen)}</span>
                </Row>
                <Row label={L('Catatan', 'Entries')}>{count}</Row>
              </dl>
              <Disclosure summary={L('Lihat catatan', 'See the entries')}>
                {own.map((e) => {
                  const booking = one(e.bookings);
                  return (
                    <div key={e.id} className="row-line text-sm">
                      <span>
                        {L(...(LEDGER_KIND[e.kind] ?? LEDGER_KIND.adjustment))}
                        {booking && (
                          <>
                            {' · '}
                            <Link href={`/admin/bookings/${booking.id}`} className="underline">{booking.reference}</Link>
                          </>
                        )}
                        <span className="block text-muted">{[formatDateTime(e.created_at, locale), e.note].filter(Boolean).join(' · ')}</span>
                      </span>
                      <span>{formatRM(e.amount_sen)}</span>
                    </div>
                  );
                })}
              </Disclosure>
              <div className="mt-3" data-testid="host-bank-details">
                <h3 className="font-bold">{L('Butiran bank hos', 'Host’s bank details')}</h3>
                {hasBank ? (
                  <dl>
                    <Row label={L('Bank', 'Bank')}>{host.bank_name || '-'}</Row>
                    <Row label={L('Nama pemegang akaun', 'Account holder')}>{host.bank_account_name || '-'}</Row>
                    <Row label={L('Nombor akaun', 'Account number')}>
                      <span className="font-mono break-all" data-testid="host-bank-account-no">{host.bank_account_no}</span>
                    </Row>
                  </dl>
                ) : (
                  <p className="notice notice-warn mt-1 text-sm font-semibold" data-testid="host-bank-missing">
                    {L('Hos belum memberikan butiran bank. Minta hos mengemas kininya di Tetapan.', 'The host has not given bank details. Ask the host to add them in Settings.')}
                  </p>
                )}
              </div>
              <div className="mt-4">
                <AdminForm
                  action={recordPayoutAction}
                  hidden={{ host_id: host.id, expected_sen: String(balanceSen), form_id: `payout-${host.id}-` }}
                  submitLabel={L('Rekod bayaran', 'Record the payout')}
                  confirm={L(
                    `Pastikan pindahan bank sebanyak ${formatRM(balanceSen)} telah dibuat kepada ${hostName(host)}. Semua catatan yang belum dibayar akan ditandakan sebagai dibayar dan hos dimaklumkan.`,
                    `Make sure the bank transfer of ${formatRM(balanceSen)} to ${hostName(host)} was made. Every unpaid entry will be marked paid and the host told.`,
                  )}
                  confirmFields={['reference']}
                  fields={[
                    {
                      name: 'reference',
                      label: L('Rujukan pindahan bank', 'Bank transfer reference'),
                      required: true,
                      hint: L('Rujukan daripada resit atau penyata bank. Ia dihantar kepada hos.', 'The reference from the transfer receipt or bank statement. It is sent to the host.'),
                    },
                    { name: 'note', label: L('Nota (admin sahaja)', 'Note (admin only)'), type: 'textarea', rows: 2 },
                  ]}
                />
              </div>
            </div>
          </Section>
        );
      })}

      <Section id="entry" title={L('Penalti atau pelarasan', 'Penalty or adjustment')}>
        {hosts.length === 0 ? (
          <Empty>{L('Tiada hos komuniti lagi.', 'No community hosts yet.')}</Empty>
        ) : (
          <Disclosure summary={L('Rekod penalti atau pelarasan', 'Record a penalty or adjustment')}>
            <p className="field-hint mb-3">
              {L(
                'Penalti mengurangkan apa yang perlu dibayar kepada hos. Pelarasan menambah, atau mengurangkan jika jumlahnya bermula dengan tanda tolak (contohnya -50 selepas bayaran balik sewa). Hos nampak nota ini.',
                'A penalty takes off what the host is owed. An adjustment adds, or takes off when the amount starts with a minus sign (for example -50 after a rental refund). The host sees the note.',
              )}
            </p>
            <AdminForm
              action={recordLedgerEntryAction}
              hidden={{ idempotency_key: crypto.randomUUID(), form_id: 'entry-' }}
              submitLabel={L('Semak dan rekod', 'Review and record')}
              confirm={L('Rekod catatan ini dalam lejar hos?', 'Record this entry on the host’s ledger?')}
              confirmFields={['host_id', 'kind', 'amount', 'note']}
              fields={[
                { name: 'host_id', label: L('Hos', 'Host'), type: 'select', required: true, options: hosts.map((h) => ({ value: h.id, label: hostName(h) })) },
                {
                  name: 'kind',
                  label: L('Jenis', 'Kind'),
                  type: 'select',
                  required: true,
                  options: [
                    { value: 'penalty', label: L(...LEDGER_KIND.penalty) },
                    { value: 'adjustment', label: L(...LEDGER_KIND.adjustment) },
                  ],
                },
                { name: 'amount', label: L('Jumlah (RM)', 'Amount (RM)'), required: true, inputMode: 'text' },
                { name: 'note', label: L('Nota (dipaparkan kepada hos)', 'Note (shown to the host)'), type: 'textarea', rows: 2, required: true },
              ]}
            />
          </Disclosure>
        )}
      </Section>

      <Section id="paid" title={L('Bayaran lalu', 'Past payouts')}>
        {payouts.length === 0 && <Empty>{L('Belum ada bayaran direkodkan.', 'No payouts recorded yet.')}</Empty>}
        {payouts.map((p) => {
          const host = one(p.hosts);
          return (
            <div key={p.id} className="row-line text-sm" data-testid={`payout-${p.id}`}>
              <span>
                {host ? <Link href={`/admin/hosts/${host.id}`} className="underline">{hostName(host)}</Link> : '-'}
                <span className="block text-muted">
                  {formatDateTime(p.paid_at, locale)} · {L('Rujukan', 'Reference')}: {p.reference}
                </span>
                {p.note && <span className="block text-muted">{p.note}</span>}
              </span>
              <span>{formatRM(p.amount_sen)}</span>
            </div>
          );
        })}
      </Section>
    </div>
  );
}
