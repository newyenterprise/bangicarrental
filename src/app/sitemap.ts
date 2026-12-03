import type { MetadataRoute } from 'next';
import { createServiceClient } from '@/lib/supabase/server';

// Listed cars change at any time, so build the sitemap per request rather than once at build time.
export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = (process.env.APP_URL || 'https://bangicarrental.my').replace(/\/$/, '');
  const routes: MetadataRoute.Sitemap = [{ url: `${base}/`, changeFrequency: 'weekly', priority: 1 }];
  try {
    // The public view only holds listed cars; it never exposes private details.
    const { data, error } = await createServiceClient().from('public_vehicles').select('id').order('sort_order').order('id');
    if (error) throw error;
    for (const car of data ?? []) routes.push({ url: `${base}/cars/${car.id as string}`, changeFrequency: 'weekly', priority: 0.8 });
  } catch {
    // A database problem must not take the sitemap down: the static routes are still worth serving.
  }
  return routes;
}
