import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteFooter, SiteHeader, TestModeBanner } from '@/components/SiteChrome';
import { getHost } from '@/lib/host/auth';
import { getLocale, pick } from '@/lib/i18n/server';

export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * The frame of the host area: the site header, a small menu for approved hosts, and a narrow column.
 * Each page checks who may see it; the apply page is open to any signed-in user.
 */
export default async function HostLayout({ children }: { children: React.ReactNode }) {
  const L = pick(await getLocale());
  const session = await getHost();
  const approved = session?.host.status === 'approved';
  return (
    <>
      <TestModeBanner />
      <SiteHeader />
      {approved && (
        <nav aria-label={L('Menu hos', 'Host menu')} className="container-narrow flex flex-wrap gap-1">
          <Link href="/host" className="btn-plain text-sm">{L('Kereta saya', 'My cars')}</Link>
          <Link href="/host/bookings" className="btn-plain text-sm">{L('Tempahan', 'Bookings')}</Link>
          <Link href="/host/calendar" className="btn-plain text-sm">{L('Kalendar', 'Calendar')}</Link>
          <Link href="/host/earnings" className="btn-plain text-sm">{L('Pendapatan', 'Earnings')}</Link>
          <Link href="/host/settings" className="btn-plain text-sm">{L('Tetapan', 'Settings')}</Link>
        </nav>
      )}
      <main className="container-narrow max-w-2xl space-y-5 py-4">{children}</main>
      <SiteFooter />
    </>
  );
}
