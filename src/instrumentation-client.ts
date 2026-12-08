import * as Sentry from '@sentry/nextjs';
import { sentryOptions } from './observability/sentry-options';

/** Browser error reporting (only when NEXT_PUBLIC_SENTRY_DSN is set). No session replay. */
const options = sentryOptions(process.env.NEXT_PUBLIC_SENTRY_DSN);
if (options) Sentry.init(options);

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
