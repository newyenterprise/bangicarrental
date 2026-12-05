import { NextResponse } from 'next/server';
import { autocomplete, mapsMode } from '@/lib/maps';
import { clientKey, takeToken } from '@/lib/rate-limit';
import { SESSION_TOKEN } from '@/lib/trip-rules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Address suggestions for the booking form: `GET ?q=&token=&locale=`. The
 * Google key stays on the server; the browser only sees the suggestions.
 * `unavailable: true` means "type the address later or pick another place",
 * never an error, so the rest of the form keeps working.
 */
export async function GET(request: Request) {
  // Counted before anything else, so a script sending bad requests is slowed too. The key is the address Cloudflare
  // saw, never the client's own x-forwarded-for (see clientKey).
  if (!takeToken(`places:${clientKey(request.headers)}`, 30, 60_000)) {
    return NextResponse.json({ error: 'TOO_MANY_REQUESTS' }, { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } });
  }

  const params = new URL(request.url).searchParams;
  const q = (params.get('q') ?? '').trim();
  const token = params.get('token') ?? '';
  if (q.length < 3 || q.length > 120 || !SESSION_TOKEN.test(token)) {
    return NextResponse.json({ error: 'BAD_REQUEST' }, { status: 400, headers: NO_STORE });
  }

  if (mapsMode() === 'off') return NextResponse.json({ suggestions: [], unavailable: true }, { headers: NO_STORE });
  try {
    const suggestions = await autocomplete(q, token, params.get('locale') === 'ms' ? 'ms' : 'en');
    return NextResponse.json({ suggestions }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ suggestions: [], unavailable: true }, { headers: NO_STORE });
  }
}
