import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
];

const nextConfig: NextConfig = {
  // Self-contained server bundle for the Docker image.
  output: 'standalone',
  poweredByHeader: false,
  experimental: {
    // `pnpm test:local` turns the dev server's Turbopack cache off (DEV_FILESYSTEM_CACHE=off). The cache is saved to
    // .next/dev/cache and compacted in the background; on this project the compaction took 10 to 30 seconds at a time,
    // during which pages took as long to answer and the browser tests timed out, and a cache left by an earlier run
    // was seen to make the next server recompile after every request (the page reloaded under the test) until `.next` was deleted.
    // `pnpm dev` keeps the cache.
    turbopackFileSystemCacheForDev: process.env.DEV_FILESYSTEM_CACHE !== 'off',
  },
  turbopack: {
    rules: {
      '*.css': {
        loaders: ['@tailwindcss/turbopack'],
        as: '*.css',
      },
    },
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
