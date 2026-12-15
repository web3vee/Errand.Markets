import { deliverNotification } from '@/server/deliver-notification';
import { inngest } from '@/server/jobs';
import { monitored, reportError } from '@/server/observability';
import { fanOutPublished, sweep } from '@/server/workflows';

/** Reported once a job has used up its retries (each retry is Inngest's to show). */
const failed = (job: string) => async ({ error }: { error: unknown }) => { reportError('job.failed', error, { job }); };

/** The sweeper's schedule; also the Sentry cron monitor's, which alerts if it stops running. */
export const SWEEP_CRON = '*/5 * * * *';

// Inngest v4: triggers are part of the function options.
export const deliverFn = inngest.createFunction(
  { id: 'notifications-deliver', retries: 4, triggers: [{ event: 'notifications/deliver' }], onFailure: failed('notifications/deliver') },
  async ({ event, step }) => step.run('deliver', () => deliverNotification(String((event.data as { deliveryId: string }).deliveryId))),
);

export const publishedFn = inngest.createFunction(
  { id: 'errands-published-fanout', retries: 3, triggers: [{ event: 'errands/published' }], onFailure: failed('errands/published') },
  async ({ event, step }) => step.run('fan-out', () => fanOutPublished(String((event.data as { errandId: string }).errandId))),
);

export const sweepFn = inngest.createFunction(
  { id: 'errands-sweeper', triggers: [{ cron: SWEEP_CRON }], onFailure: failed('sweep') },
  async ({ step }) => step.run('sweep', () => monitored('errands-sweeper', SWEEP_CRON, () => sweep())),
);

export const functions = [deliverFn, publishedFn, sweepFn];
