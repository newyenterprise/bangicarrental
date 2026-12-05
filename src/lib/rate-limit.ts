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
 * The key a client is counted under in takeToken. Only the address that actually connected to our proxy can be trusted:
 * Traefik (coolify-proxy) appends it as the LAST hop of `x-forwarded-for`, whatever the client sent before it. Not
 * `x-real-ip`: the proxy runs with `forwardedHeaders.trustedIPs` set to Cloudflare's ranges, so for a request that
 * arrives from a Cloudflare edge it keeps a client-written `X-Real-Ip` (and the earlier `x-forwarded-for` hops), and a
 * visitor could send a new one each time. So:
 *   1. the peer is the last `x-forwarded-for` hop; with no `x-forwarded-for` at all (local development, tests) it is
 *      `x-real-ip`, which a present `x-forwarded-for` never loses to;
 *   2. if the peer is one of Cloudflare's addresses (isCloudflareIp) and `cf-connecting-ip` is present, the key is that
 *      header, the visitor Cloudflare saw (a client cannot set it through Cloudflare, and a direct connection has a
 *      non-Cloudflare peer, so a forged one is not believed);
 *   3. otherwise the key is the peer itself, else `unknown` (every such caller shares it).
 * The trustedIPs list in coolify-proxy must stay Cloudflare-only: trusting any other address would let it write the
 * last hop. At most 64 characters, so a long header cannot grow the limiter's memory.
 */
export function clientKey(headers: { get(name: string): string | null }): string {
  const clean = (value: string | null | undefined) => value?.trim().slice(0, 64) || null;
  const hops = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);
  const peer = hops.length > 0 ? clean(hops[hops.length - 1]) : clean(headers.get('x-real-ip'));
  const visitor = clean(headers.get('cf-connecting-ip'));
  if (visitor && peer && isCloudflareIp(peer)) return visitor;
  return peer ?? 'unknown';
}
