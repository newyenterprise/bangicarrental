import type { Metadata } from 'next';
import Link from 'next/link';
import { LEDGER_KIND } from '@/lib/admin/labels';
import { requireHost } from '@/lib/host/auth';
import { balanceOf, isPayable, listHostLedger, listHostPayouts, type HostLedgerEntry } from '@/lib/host/ledger';
import { getLocale, pick } from '@/lib/i18n/server';
import { formatRM } from '@/lib/money';
import { formatDate, formatDateTime } from '@/lib/time';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Pendapatan', 'Earnings') };
}

/**
 * What the host has earned: what is owed now, the entries not paid yet, and every bank transfer made to them with
 * the entries it paid. Read as the host (row level security); booking references come from host_bookings.
 */
export default async function HostEarningsPage() {
  await requireHost('/host/earnings');
  const locale = await getLocale();
  const L = pick(locale);
  const [entries, payouts] = await Promise.all([listHostLedger(), listHostPayouts()]);
  const balance = balanceOf(entries);
  const unpaid = entries.filter((e) => e.payout_id === null);

  const entryRow = (e: HostLedgerEntry) => (
    <li key={e.id} className="flex flex-wrap items-start justify-between gap-2 border-b border-line-soft py-3 text-sm last:border-b-0" data-testid="earnings-entry">
      <span>
        <strong className="block">
          {L(...(LEDGER_KIND[e.kind] ?? LEDGER_KIND.adjustment))}
          {e.booking_id && e.booking_reference && (
            <>
              {' · '}
              <Link href={`/host/bookings/${e.booking_id}`} className="underline">{e.booking_reference}</Link>
            </>
          )}
        </strong>
        <span className="block text-muted">{formatDate(e.created_at, locale)}</span>
        {e.note && <span className="block text-muted">{e.note}</span>}
        {!e.payout_id && !isPayable(e) && (
          <span className="block text-muted">{L('Boleh dibayar dari', 'Payable from')} {formatDateTime(e.payable_at, locale)}</span>
        )}
      </span>
      <span className={`font-bold ${e.amount_sen < 0 ? 'text-danger' : ''}`}>{formatRM(e.amount_sen)}</span>
    </li>
  );

  return (
    <>
      <h1 className="h-display text-3xl">{L('Pendapatan', 'Earnings')}</h1>

      <section className="card" aria-labelledby="balance-title">
        <h2 id="balance-title" className="text-sm font-bold text-muted">{L('Perlu dibayar kepada anda', 'Owed to you now')}</h2>
        <p className="h-display mt-1 text-4xl" data-testid="earnings-balance">{formatRM(Math.max(0, balance))}</p>
        <p className="field-hint mt-2">
          {balance < 0
            ? L(
                `Penalti atau pelarasan melebihi pendapatan anda sebanyak ${formatRM(-balance)}. Jumlah ini ditolak daripada pendapatan anda yang seterusnya.`,
                `Penalties or adjustments exceed your earnings by ${formatRM(-balance)}. This is taken off your next earnings.`,
              )
            : L(
                'Anda memperoleh sewa tolak komisen bagi setiap tempahan selepas kereta dipulangkan. Kami membayar melalui pindahan bank ke akaun dalam Tetapan, dan memaklumkan anda melalui emel.',
                'You earn the rental less the commission on every booking once the car is returned. We pay by bank transfer to the account in Settings, and tell you by email.',
              )}
        </p>
      </section>

      <section className="card" aria-labelledby="unpaid-title">
        <h2 id="unpaid-title" className="mb-2 text-xl font-bold tracking-tight">{L('Belum dibayar', 'Not paid yet')} ({unpaid.length})</h2>
        {unpaid.length === 0 ? (
          <p className="py-2 text-sm text-muted">{L('Tiada pendapatan yang belum dibayar.', 'Nothing waiting to be paid.')}</p>
        ) : (
          <ul data-testid="earnings-unpaid">{unpaid.map(entryRow)}</ul>
        )}
      </section>

      <section className="card" aria-labelledby="payouts-title">
        <h2 id="payouts-title" className="mb-2 text-xl font-bold tracking-tight">{L('Bayaran yang diterima', 'Payments made to you')} ({payouts.length})</h2>
        {payouts.length === 0 && <p className="py-2 text-sm text-muted">{L('Belum ada bayaran.', 'No payments yet.')}</p>}
        {payouts.map((p) => {
          const paid = entries.filter((e) => e.payout_id === p.id);
          return (
            <div key={p.id} className="border-b border-line-soft py-3 last:border-b-0" data-testid={`host-payout-${p.id}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span>
                  <strong className="block">{formatDate(p.paid_at, locale)}</strong>
                  <span className="block text-sm text-muted">{L('Rujukan pindahan', 'Transfer reference')}: {p.reference}</span>
                </span>
                <strong>{formatRM(p.amount_sen)}</strong>
              </div>
              {paid.length > 0 && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-sm underline">{L('Lihat apa yang dibayar', 'See what it paid')} ({paid.length})</summary>
                  <ul>{paid.map(entryRow)}</ul>
                </details>
              )}
            </div>
          );
        })}
      </section>
    </>
  );
}
