import * as Sentry from '@sentry/nextjs';
import { sentryOptions } from './observability/sentry-options';

/** Server and edge start-up: error reporting (only when SENTRY_DSN is set). */
export function register() {
  const options = sentryOptions(process.env.SENTRY_DSN ?? process.env.NEXT_PUBLIC_SENTRY_DSN);
  if (options) Sentry.init(options);
}

/** Errors thrown while rendering pages, in server actions and route handlers (a no-op without a DSN). */
export const onRequestError = Sentry.captureRequestError;
