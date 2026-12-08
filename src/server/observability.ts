import 'server-only';
import * as Sentry from '@sentry/nextjs';
import { scrubDeep, scrubText } from '@/lib/scrub';

/**
 * Errors and alerts (docs/architecture/15). Everything is logged as one JSON line (Vercel logs) and,
 * when Sentry is configured, also sent there, scrubbed of personal data. Without a DSN the Sentry calls
 * do nothing, so local and sandbox runs behave as before.
 *
 * - `reportError`: something failed and was handled (the request carried on, or a retry will happen).
 * - `alert`: something a person must look at even though nothing threw (a reconciliation finding).
 * - `monitored`: a scheduled job; Sentry alerts if it stops checking in or fails.
 */
type Context = Record<string, string | number | boolean | null | undefined>;
const TAG_KEYS = ['market', 'provider', 'job', 'kind'] as const;
const tagsOf = (ctx: Context) => Object.fromEntries(TAG_KEYS.filter((k) => ctx[k] != null).map((k) => [k, String(ctx[k])]));

function log(level: 'error' | 'warn', msg: string, ctx: Context, err?: unknown) {
  const line = JSON.stringify(scrubDeep({ level, msg, ...ctx, ...(err === undefined ? {} : { error: scrubText(errorText(err)) }) }));
  if (level === 'error') console.error(line);
  else console.warn(line);
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/** A handled failure. `msg` is a stable name (e.g. 'webhook.failed'): reports group by it. */
export function reportError(msg: string, err: unknown, ctx: Context = {}) {
  log('error', msg, ctx, err);
  Sentry.withScope((scope) => {
    scope.setTags({ event: msg, ...tagsOf(ctx) });
    scope.setContext('details', scrubDeep(ctx));
    scope.setFingerprint(['{{ default }}', msg]);
    Sentry.captureException(err instanceof Error ? err : new Error(`${msg}: ${errorText(err)}`));
  });
}

/**
 * Something a person must act on. One Sentry issue per `fingerprint` (repeats of the same problem add to
 * it instead of opening new ones), so give the thing's identity, e.g. ['reconciliation', kind, subject].
 */
export function alert(msg: string, ctx: Context = {}, opts: { fingerprint?: string[]; level?: 'error' | 'warning' } = {}) {
  log(opts.level === 'warning' ? 'warn' : 'error', msg, ctx);
  Sentry.withScope((scope) => {
    scope.setLevel(opts.level ?? 'error');
    scope.setTags({ event: msg, ...tagsOf(ctx) });
    scope.setContext('details', scrubDeep(ctx));
    scope.setFingerprint(opts.fingerprint ?? [msg]);
    Sentry.captureMessage(msg);
  });
}

/** Run a scheduled job as a Sentry cron monitor (missed or failed runs alert). Plain call without Sentry. */
export async function monitored<T>(slug: string, crontab: string, fn: () => Promise<T>): Promise<T> {
  if (!Sentry.isInitialized()) return fn();
  return Sentry.withMonitor(slug, fn, { schedule: { type: 'crontab', value: crontab }, checkinMargin: 5, maxRuntime: 10, timezone: 'UTC' });
}
