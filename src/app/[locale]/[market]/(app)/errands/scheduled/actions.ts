'use server';

import { redirect } from 'next/navigation';
import { pauseSchedule, resumeSchedule, ScheduleError, skipNextRun, stopSchedule, updateSchedule } from '@/modules/schedules/service';
import { ErrandError } from '@/modules/errands/service';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import { zonedLocalToUtc } from '@/lib/time';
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

/** Edit a schedule in place (docs/architecture/19): what's posted and when. Errors come back as ?err=<code>. */
export async function editScheduleAction(locale: string, slug: string, scheduleId: string, form: FormData) {
  const list = `/${locale}/${slug}/errands/scheduled`;
  const here = `${list}/${scheduleId}/edit`;
  const { account, market } = await requireAccount(locale, slug, here);
  const kind = String(form.get('kind'));
  const price = parseAmountToMinor(String(form.get('price') ?? ''), market.currency.minorUnit, market.formatLocale);
  if (price === null || price <= 0n) redirect(`${here}?err=invalid_price`);
  const at = kind === 'once' ? zonedLocalToUtc(String(form.get('liveAt') ?? ''), market.timezone) : null;
  if (kind === 'once' && !at) redirect(`${here}?err=invalid_time`);
  const rule = kind === 'once'
    ? { kind: 'once' as const, at: at! }
    : { kind: 'weekly' as const, weekdays: form.getAll('liveDays').map(Number), localTime: String(form.get('liveTime') ?? ''), untilDate: String(form.get('liveUntil') ?? '') || null };
  try {
    await updateSchedule(defaultDb(), account.id, scheduleId, {
      title: String(form.get('title') ?? '').trim(), description: String(form.get('description') ?? '').trim(), priceMinor: price!,
      windowMinutes: Number(form.get('windowMinutes')) || null, rule,
    });
  } catch (e) {
    if (e instanceof ScheduleError || e instanceof ErrandError) redirect(`${here}?err=${encodeURIComponent(e.code)}`);
    throw e;
  }
  redirect(`${list}?ok=edited`);
}
