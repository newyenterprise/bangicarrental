import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader } from '@/components/SiteChrome';
import { requireUser } from '@/lib/auth';
import type { BankDetails } from '@/lib/bank-details';
import { fmt } from '@/lib/i18n/config';
import { getI18n } from '@/lib/i18n/server';
import { createUserClient } from '@/lib/supabase/server';
import { formatDate } from '@/lib/time';
import { BankForm } from './BankForm';

export async function generateMetadata(): Promise<Metadata> {
  const { d } = await getI18n();
  return { title: d.bank.metaTitle, robots: { index: false } };
}

export default async function BankDetailsPage() {
  const user = await requireUser('/account/bank');
  const { locale, d } = await getI18n();
  // Read with the renter's own session: the policy returns only their own row.
  const { data } = await (await createUserClient())
    .from('renter_bank_details')
    .select('bank_name, account_name, account_no, updated_at')
    .eq('user_id', user.id)
    .maybeSingle();
  const saved: BankDetails | null = data ? { bank_name: data.bank_name, account_name: data.account_name, account_no: data.account_no } : null;

  return (
    <>
      <SiteHeader />
      <main className="container-narrow max-w-md py-4">
        <Link href="/account" className="btn-plain -ml-2 text-sm underline">
          {d.common.back}
        </Link>
        <h1 className="h-display mt-2 text-4xl">{d.bank.title}</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">{d.bank.intro}</p>
        <section className="card mt-4" aria-labelledby="bank-title">
          <h2 id="bank-title" className="sr-only">{d.bank.title}</h2>
          {data && <p className="mb-4 text-sm text-muted">{fmt(d.bank.savedAt, { date: formatDate(data.updated_at, locale) })}</p>}
          <BankForm saved={saved} />
          <p className="mt-4 text-sm leading-relaxed text-muted">{d.bank.privacy}</p>
        </section>
      </main>
    </>
  );
}
