import type { BrowserOptions, NodeOptions } from '@sentry/nextjs';
import { scrubDeep, scrubEvent } from '@/lib/scrub';

/**
 * Shared Sentry settings (docs/architecture/15). Error reporting is off unless a DSN is set.
 * No personal data: the SDK collects no user details, cookies, bodies or query strings, only a few
 * headers, and every event and breadcrumb is scrubbed as well (phone numbers,
 * emails, tokens, account numbers; cookies, bodies and query strings dropped) before it is sent.
 */
export function sentryOptions(dsn: string | undefined): (NodeOptions & BrowserOptions) | null {
  if (!dsn) return null;
  const rate = Number(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE ?? 0);
  return {
    dsn,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.NODE_ENV,
    release: process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA || undefined,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ['user-agent', 'content-type', 'accept-language'] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
    },
    includeServerName: false,
    tracesSampleRate: Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0,
    // Whole transactions, so beforeSendTransaction (our scrubber) sees them if tracing is turned on.
    traceLifecycle: 'static',
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (b) => scrubDeep(b),
  };
}
