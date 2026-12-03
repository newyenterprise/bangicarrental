// The check that keeps tests away from a hosted Supabase project. It is a file of its own, with no
// imports, because the Playwright config (which Playwright compiles itself) uses it as well as
// scripts/local-stack.mjs and the integration test.

/** True only for a Supabase URL that points at this machine (localhost or 127.0.0.1). */
export function isLocalSupabaseUrl(value) {
  try {
    const { protocol, hostname } = new URL(value ?? '');
    return (protocol === 'http:' || protocol === 'https:') && (hostname === 'localhost' || hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/**
 * Throws unless SUPABASE_URL (when there is one) is a local address or ALLOW_REMOTE_TESTS=1 is set. Used by
 * the Playwright config and the integration test so that a plain `pnpm test:e2e` or `pnpm test:integration`
 * cannot write test data to a hosted project by accident.
 * @param {string | undefined} url
 * @param {string} source
 * @param {Record<string, string | undefined>} [env]
 */
export function assertLocalOrAllowed(url, source, env = process.env) {
  if (!url || isLocalSupabaseUrl(url) || env.ALLOW_REMOTE_TESTS === '1') return;
  throw new Error(
    `${source}: SUPABASE_URL (${new URL(url).host}) is not a local address, and these tests write data. ` +
      'Use `pnpm test:local`, or set ALLOW_REMOTE_TESTS=1 if you really mean to run them against that project.',
  );
}
