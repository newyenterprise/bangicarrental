import type { Metadata } from 'next';
import Link from 'next/link';
import { requireHost } from '@/lib/host/auth';
import { getLocale, pick } from '@/lib/i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  const L = pick(await getLocale());
  return { title: L('Kereta saya', 'My cars') };
}

// A placeholder for the host's car list, which replaces it with the list of their cars.
export default async function HostHomePage() {
  const { host } = await requireHost('/host');
  const L = pick(await getLocale());
  return (
    <>
      <h1 className="h-display text-3xl">{L('Kereta saya', 'My cars')}</h1>
      <div className="notice" data-testid="host-approved">
        <strong>{L(`Anda hos yang diluluskan, ${host.display_name}.`, `You are an approved host, ${host.display_name}.`)}</strong>
        <p className="mt-1 text-sm">{L('Senarai kereta anda akan dipaparkan di sini.', 'Your cars will be listed here.')}</p>
      </div>
      <p>
        <Link href="/host/settings" className="btn btn-secondary">{L('Tetapan hos', 'Host settings')}</Link>
      </p>
    </>
  );
}
