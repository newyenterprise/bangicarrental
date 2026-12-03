import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader } from '@/components/SiteChrome';
import { DriverStatusTag } from '@/components/renter/StatusTags';
import { claimBookings, requireUser } from '@/lib/auth';
import { listAccountDrivers } from '@/lib/drivers';
import { getI18n } from '@/lib/i18n/server';
import { createDriver } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const { d } = await getI18n();
  return { title: d.driver.listTitle, robots: { index: false } };
}

export default async function DriversPage() {
  const user = await requireUser('/account/drivers');
  // Drivers of guest bookings made with this email join the account as their bookings do.
  await claimBookings(user);
  const { d } = await getI18n();
  const drivers = await listAccountDrivers(user.id);

  return (
    <>
      <SiteHeader />
      <main className="container-narrow space-y-5 py-4">
        <Link href="/bookings" className="btn-plain -ml-2 text-sm">
          <span aria-hidden>←</span>&nbsp;{d.bookings.title}
        </Link>
        <header>
          <h1 className="h-display text-4xl">{d.driver.listTitle}</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">{d.driver.listIntro}</p>
        </header>

        {drivers.length === 0 ? (
          <p className="card text-muted">{d.driver.listEmpty}</p>
        ) : (
          <ul className="space-y-3">
            {drivers.map((driver) => (
              <li key={driver.id} className="card" data-testid={`driver-${driver.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p>
                    <strong>{driver.full_name || d.driver.noName}</strong>
                    <span className="block text-sm text-muted">{driver.is_self ? d.driver.self : d.driver.other}</span>
                  </p>
                  <DriverStatusTag status={driver.status} d={d} />
                </div>
                {driver.status === 'correction_requested' && driver.correction_reason && (
                  <p className="notice notice-danger mt-2 text-sm whitespace-pre-line">{driver.correction_reason}</p>
                )}
                <Link href={`/account/drivers/${driver.id}`} className="btn btn-sm btn-secondary mt-3">
                  {d.driver.open}
                </Link>
              </li>
            ))}
          </ul>
        )}

        <form action={createDriver}>
          <button type="submit" className="btn btn-secondary w-full sm:w-auto">+ {d.driver.addNew}</button>
        </form>
      </main>
    </>
  );
}
