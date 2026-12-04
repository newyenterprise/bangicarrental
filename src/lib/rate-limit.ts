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
