import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  images: { formats: ['image/avif', 'image/webp'] },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(self), geolocation=(self), microphone=(self)' },
        ],
      },
    ];
  },
};

/**
 * Sentry's build step (docs/architecture/20): packages the server instrumentation correctly and, only when
 * SENTRY_AUTH_TOKEN (+ SENTRY_ORG, SENTRY_PROJECT) is set, uploads source maps and then deletes them from
 * the build so they're never served. Without a token it uploads nothing.
 */
export default withSentryConfig(withNextIntl(nextConfig), {
  silent: !process.env.CI,
  telemetry: false,
  // No managed tunnel: on Vercel it would write src/app/sentry-tunnel/route.js during the build, which fails
  // the type check. Browser reports go straight to Sentry's ingest host.
  tunnelRoute: false,
  sourcemaps: { disable: process.env.SENTRY_AUTH_TOKEN ? false : 'disable-upload', deleteSourcemapsAfterUpload: true },
});
