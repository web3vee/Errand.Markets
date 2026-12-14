'use server';

import { redirect } from 'next/navigation';
import { pauseSchedule, resumeSchedule, ScheduleError, skipNextRun, stopSchedule } from '@/modules/schedules/service';
import { defaultDb, requireAccount } from '@/server/context';

/** Scheduled errands (docs/architecture/19): the owner's controls. Each re-checks the session and ownership. */
export async function scheduleAction(locale: string, slug: string, scheduleId: string, op: 'pause' | 'resume' | 'skip' | 'stop') {
  const to = `/${locale}/${slug}/errands/scheduled`;
  const { account } = await requireAccount(locale, slug, to);
  const db = defaultDb();
  try {
    if (op === 'pause') await pauseSchedule(db, account.id, scheduleId);
    else if (op === 'resume') await resumeSchedule(db, account.id, scheduleId);
    else if (op === 'skip') await skipNextRun(db, account.id, scheduleId);
    else await stopSchedule(db, account.id, scheduleId);
  } catch (e) {
    if (e instanceof ScheduleError) redirect(`${to}?err=${e.code}`);
    throw e;
  }
  redirect(`${to}?ok=${op}`);
}
