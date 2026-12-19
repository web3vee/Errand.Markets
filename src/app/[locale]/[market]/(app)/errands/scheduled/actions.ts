'use server';

import { redirect } from 'next/navigation';
import { pauseSchedule, resumeSchedule, ScheduleError, skipNextRun, stopSchedule, updateSchedule } from '@/modules/schedules/service';
import { ErrandError, type StopInput } from '@/modules/errands/service';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import { zonedLocalToUtc } from '@/lib/time';
import { getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { formatMoney } from '@/lib/money';
import { parseMarketPhone } from '@/lib/phone';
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

export type EditState = { error?: string } | null;

const Stop = z.object({
  kind: z.enum(['pickup', 'purchase', 'collect', 'dropoff']),
  serviceAreaId: z.string().uuid(),
  lat: z.number().nullable(), lng: z.number().nullable(), pinSource: z.enum(['area_center', 'device', 'map']),
  landmark: z.string().trim().min(3).max(200),
  contactName: z.string().trim().max(60).nullable(), contactPhone: z.string().trim().max(32).nullable(),
  instructions: z.string().trim().max(300).nullable(),
});
const EditPayload = z.object({
  title: z.string().trim().min(3).max(80),
  description: z.string().trim().max(2000),
  price: z.string().max(20),
  windowMinutes: z.number().int().nullable(),
  requiresPurchase: z.boolean(),
  items: z.array(z.object({ name: z.string().trim().min(1).max(80), qty: z.number().int().min(1).max(999), price: z.string().max(20) })).max(30),
  stops: z.array(Stop).min(1).max(3),
  offerFirstTo: z.string().uuid().nullable(),
  schedule: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('once'), local: z.string().max(20) }),
    z.object({ kind: z.literal('weekly'), weekdays: z.array(z.number().int()).max(7), time: z.string().max(5), until: z.string().max(10).nullable() }),
  ]),
});

/**
 * Edit a schedule in place (docs/architecture/19): what's posted (title, details, price, items, places,
 * saved Runner, time window) and when. Errors come back to the form; success goes to the list.
 */
export async function editScheduleAction(locale: string, slug: string, scheduleId: string, _prev: EditState, form: FormData): Promise<EditState> {
  const list = `/${locale}/${slug}/errands/scheduled`;
  const { account, market } = await requireAccount(locale, slug, `${list}/${scheduleId}/edit`);
  const t = await getTranslations({ locale });
  const fmt = (m: bigint) => formatMoney(m, market.currency, market.formatLocale);
  let raw: unknown;
  try { raw = JSON.parse(String(form.get('payload') ?? '')); } catch { return { error: t('common.error') }; }
  const parsed = EditPayload.safeParse(raw);
  if (!parsed.success) {
    const f = String(parsed.error.issues[0]?.path[0] ?? '');
    return { error: f === 'title' || f === 'description' ? t('scheduled.errors.invalid_title') : f === 'stops' ? t('post.errors.landmark') : t('common.error') };
  }
  const p = parsed.data;
  const priceMinor = parseAmountToMinor(p.price, market.currency.minorUnit, market.formatLocale);
  if (priceMinor === null || priceMinor <= 0n) return { error: t('scheduled.errors.invalid_price') };
  const items = [];
  for (const i of p.requiresPurchase ? p.items : []) {
    const unit = parseAmountToMinor(i.price, market.currency.minorUnit, market.formatLocale);
    if (unit === null) return { error: t('post.errors.amount') };
    items.push({ name: i.name, qty: i.qty, estUnitPriceMinor: unit });
  }
  const stops: StopInput[] = [];
  for (const s of p.stops) {
    let phone: string | null = null;
    if (s.contactPhone) {
      const r = parseMarketPhone(s.contactPhone, market.phoneRegions);
      if (!r.ok) return { error: t('post.errors.phone') };
      phone = r.e164;
    }
    stops.push({ kind: s.kind, serviceAreaId: s.serviceAreaId, lat: s.lat, lng: s.lng, pinSource: s.pinSource, landmark: s.landmark,
      contactName: s.contactName || null, contactPhoneE164: phone, instructions: s.instructions || null });
  }
  const at = p.schedule.kind === 'once' ? zonedLocalToUtc(p.schedule.local, market.timezone) : null;
  if (p.schedule.kind === 'once' && !at) return { error: t('post.errors.schedule_invalid_time') };
  const rule = p.schedule.kind === 'once'
    ? { kind: 'once' as const, at: at! }
    : { kind: 'weekly' as const, weekdays: p.schedule.weekdays, localTime: p.schedule.time, untilDate: p.schedule.until };
  try {
    await updateSchedule(defaultDb(), account.id, scheduleId, {
      title: p.title, description: p.description, priceMinor, windowMinutes: p.windowMinutes, rule,
      stops, requiresPurchase: p.requiresPurchase, items, offerFirstTo: p.offerFirstTo,
    });
  } catch (e) {
    if (e instanceof ScheduleError) {
      const key = t.has(`scheduled.errors.${e.code}`) ? `scheduled.errors.${e.code}` : t.has(`post.errors.schedule_${e.code}`) ? `post.errors.schedule_${e.code}` : null;
      return { error: key ? t(key as never) : t('common.error') };
    }
    if (e instanceof ErrandError) {
      const d = e.detail ?? {};
      const values = {
        amount: d.min !== undefined ? fmt(d.min as bigint) : d.max !== undefined ? fmt(d.max as bigint) : '', labels: Array.isArray(d.labels) ? (d.labels as string[]).join(', ') : '',
        kinds: Array.isArray(d.kinds) ? (d.kinds as string[]).map((k) => t(`chat.contactKinds.${k}` as never)).join(', ') : '',
      };
      return { error: t.has(`post.errors.${e.code}`) ? t(`post.errors.${e.code}` as never, values as never) : t('common.error') };
    }
    throw e;
  }
  redirect(`${list}?ok=edited`);
}
