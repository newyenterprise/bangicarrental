import { isCloudflareIp } from './cloudflare-ips';

type Window = { count: number; resetAt: number };

const MAX_KEYS = 10_000;
const windows = new Map<string, Window>();

/**
 * Fixed-window limiter kept in this server's memory: true while `key` has made
 * at most `limit` calls in the current `windowMs`. It is a brake against a
 * script hammering a paid endpoint, not an exact quota: each server instance
 * counts on its own and a restart forgets everything. At most 10 000 keys are
 * kept; the oldest is dropped to make room.
 */
export function takeToken(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  let entry = windows.get(key);
  if (entry && now >= entry.resetAt) {
    // Delete first so a renewed key moves to the end of the insertion order.
    windows.delete(key);
    entry = undefined;
  }
  if (!entry) {
    if (windows.size >= MAX_KEYS) {
      const oldest = windows.keys().next().value;
      if (oldest !== undefined) windows.delete(oldest);
    }
    entry = { count: 0, resetAt: now + windowMs };
    windows.set(key, entry);
  }
  entry.count += 1;
  return entry.count <= limit;
}

/**
 * The key a client is counted under in takeToken. The origin can be reached directly as well as through Cloudflare, and
 * a client may send any `cf-connecting-ip` it likes, so that header is believed only when the connection itself came
 * from Cloudflare: `x-real-ip` is the address that connected (our proxy, Traefik, replaces whatever the client sent),
 * and when it is one of Cloudflare's own (isCloudflareIp) `cf-connecting-ip` is the visitor Cloudflare saw. Otherwise
 * the key is `x-real-ip` itself, else the last `x-forwarded-for` hop, the one our own proxy added; the first hop is
 * never used, the client writes it. With no address at all every such caller shares the key `unknown`. At most 64
 * characters, so a long header cannot grow the limiter's memory.
 */
export function clientKey(headers: { get(name: string): string | null }): string {
  const clean = (value: string | null | undefined) => value?.trim().slice(0, 64) || null;
  const peer = clean(headers.get('x-real-ip'));
  const visitor = clean(headers.get('cf-connecting-ip'));
  if (visitor && peer && isCloudflareIp(peer)) return visitor;
  const hops = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);
  return peer ?? clean(hops[hops.length - 1]) ?? 'unknown';
}
