'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { formatMoney } from '@/lib/money';
import { parseMarketPhone } from '@/lib/phone';
import { zonedLocalToUtc } from '@/lib/time';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import { createErrand, ErrandError, type StopInput } from '@/modules/errands/service';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { defaultDb, requireVerifiedPhone } from '@/server/context';
import { onErrandPublished } from '@/server/workflows';
import { createSchedule, ScheduleError } from '@/modules/schedules/service';
import { markPlacesUsed, PlaceError, placesToAdd, savePlace } from '@/modules/places/service';
import { cleanPlaceLabel, MAX_SAVED_PLACES } from '@/modules/places/domain/places';

export type PostState = { error?: string; field?: string } | null;

const Stop = z.object({
  kind: z.enum(['pickup', 'purchase', 'collect', 'dropoff']),
  serviceAreaId: z.string().uuid(),
  lat: z.number().nullable(), lng: z.number().nullable(), pinSource: z.enum(['area_center', 'device', 'map']),
  landmark: z.string().trim().min(3).max(200),
  contactName: z.string().trim().max(60).nullable(), contactPhone: z.string().trim().max(32).nullable(),
  instructions: z.string().trim().max(300).nullable(),
  // Saved places (31): the saved place this stop came from, and a name to save it under.
  savedPlaceId: z.string().uuid().nullable().optional(),
  saveAs: z.string().max(80).nullable().optional(),
});
const Payload = z.object({
  categoryKey: z.string().regex(/^[a-z_]+$/),
  title: z.string().trim().min(3).max(80),
  description: z.string().trim().max(2000),
  requiresPurchase: z.boolean(),
  items: z.array(z.object({ name: z.string().trim().min(1).max(80), qty: z.number().int().min(1).max(999), price: z.string().max(20) })).max(30),
  stops: z.array(Stop).min(1).max(3),
  price: z.string().max(20),
  windowKind: z.enum(['asap', 'by_time']),
  windowLocal: z.string().max(20).nullable(),
  mediaIds: z.array(z.string().uuid()).max(3),
  publish: z.boolean(),
  offerFirstTo: z.string().uuid().nullable().optional(),
  businessAccountId: z.string().uuid().nullable().optional(),
  // Scheduled errands (19).
  schedule: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('once'), local: z.string().max(20) }),
    z.object({ kind: z.literal('weekly'), weekdays: z.array(z.number().int()).max(7), time: z.string().max(5), until: z.string().max(10).nullable() }),
  ]).nullable().optional(),
  windowMinutes: z.number().int().nullable().optional(),
  priority: z.boolean().optional(),
});

export async function postErrandAction(locale: string, marketSlug: string, _prev: PostState, form: FormData): Promise<PostState> {
  const { account, market, session } = await requireVerifiedPhone(locale, marketSlug, `/${locale}/${marketSlug}/errands/new`);
  const t = await getTranslations({ locale });
  const fmt = (m: bigint) => formatMoney(m, market.currency, market.formatLocale);
  let raw: unknown;
  try { raw = JSON.parse(String(form.get('payload') ?? '')); } catch { return { error: t('common.error') }; }
  const parsed = Payload.safeParse(raw);
  if (!parsed.success) {
    const f = String(parsed.error.issues[0]?.path[0] ?? '');
    const key = f === 'title' ? 'title' : f === 'description' ? 'description' : f === 'stops' ? 'landmark' : null;
    return { error: key ? t(`post.errors.${key}`) : t('common.error'), field: f };
  }
  const p = parsed.data;
  const limit = await hitRateLimit(defaultDb(), `post:${account.id}`, 20, 3600);
  if (!limit.allowed) return { error: t('auth.errors.rate_limited', { minutes: Math.ceil(limit.retryAfterSeconds / 60) }) };

  const priceMinor = parseAmountToMinor(p.price, market.currency.minorUnit, market.formatLocale);
  if (priceMinor === null) return { error: t('post.errors.amount'), field: 'price' };
  const items = [];
  for (const i of p.requiresPurchase ? p.items : []) {
    const unit = parseAmountToMinor(i.price, market.currency.minorUnit, market.formatLocale);
    if (unit === null) return { error: t('post.errors.amount'), field: 'items' };
    items.push({ name: i.name, qty: i.qty, estUnitPriceMinor: unit });
  }
  const stops: StopInput[] = [];
  for (const s of p.stops) {
    let phone: string | null = null;
    if (s.contactPhone) {
      const r = parseMarketPhone(s.contactPhone, market.phoneRegions);
      if (!r.ok) return { error: t('post.errors.phone'), field: 'stops' };
      phone = r.e164;
    }
    stops.push({ kind: s.kind, serviceAreaId: s.serviceAreaId, lat: s.lat, lng: s.lng, pinSource: s.pinSource, landmark: s.landmark,
      contactName: s.contactName || null, contactPhoneE164: phone, instructions: s.instructions || null });
  }
  // Saved places (31): check the limit before posting, so a full list doesn't leave a half-done post.
  const toSave = p.stops.map((s, i) => ({ stop: stops[i]!, label: s.saveAs === null || s.saveAs === undefined ? null : cleanPlaceLabel(s.saveAs) }));
  if (p.stops.some((s, i) => typeof s.saveAs === 'string' && toSave[i]!.label === null)) {
    return { error: t('post.errors.save_label'), field: 'stops' };
  }
  const labels = toSave.flatMap((x) => (x.label ? [x.label] : []));
  if (labels.length) {
    const { count, adding } = await placesToAdd(defaultDb(), session.claims, labels);
    if (count + adding > MAX_SAVED_PLACES) return { error: t('post.errors.saved_places_full', { max: MAX_SAVED_PLACES }), field: 'stops' };
  }
  const afterPosting = async () => {
    for (const x of toSave) {
      if (!x.label) continue;
      try {
        await savePlace(defaultDb(), { userId: account.id, onClash: 'replace', place: { label: x.label, serviceAreaId: x.stop.serviceAreaId, lat: x.stop.lat, lng: x.stop.lng,
          pinSource: x.stop.pinSource, landmark: x.stop.landmark, contactName: x.stop.contactName, contactPhoneE164: x.stop.contactPhoneE164 } });
      } catch (e) {
        // The errand is already posted; a place that can't be saved (checked above) mustn't undo that.
        if (!(e instanceof PlaceError)) throw e;
      }
    }
    await markPlacesUsed(defaultDb(), account.id, p.stops.flatMap((s) => (s.savedPlaceId ? [s.savedPlaceId] : [])));
  };

  const windowEnd = p.windowKind === 'by_time' && p.windowLocal ? zonedLocalToUtc(p.windowLocal, market.timezone) : null;
  if (p.windowKind === 'by_time' && !windowEnd) return { error: t('post.errors.invalid_window'), field: 'window' };

  if (p.schedule) {
    const rule = p.schedule.kind === 'once'
      ? { kind: 'once' as const, at: zonedLocalToUtc(p.schedule.local, market.timezone) }
      : { kind: 'weekly' as const, weekdays: p.schedule.weekdays, localTime: p.schedule.time, untilDate: p.schedule.until };
    if (rule.kind === 'once' && !rule.at) return { error: t('post.errors.schedule_invalid_time'), field: 'schedule' };
    try {
      await createSchedule(defaultDb(), {
        customerId: account.id, marketId: market.id, businessAccountId: p.businessAccountId ?? null,
        template: { categoryKey: p.categoryKey, title: p.title, description: p.description, priceMinor, requiresPurchase: p.requiresPurchase, items, stops,
          windowMinutes: p.windowMinutes ?? null, offerFirstTo: p.offerFirstTo ?? null, priority: p.priority === true },
        rule: rule.kind === 'once' ? { kind: 'once', at: rule.at! } : rule,
      });
    } catch (e) {
      if (e instanceof ScheduleError) return { error: t(`post.errors.schedule_${e.code}` as never), field: 'schedule' };
      if (e instanceof ErrandError) return errandError(e);
      throw e;
    }
    await afterPosting();
    redirect(`/${locale}/${marketSlug}/errands/scheduled?ok=created`);
  }

  let outcome;
  try {
    outcome = await createErrand(defaultDb(), {
      customerId: account.id, marketId: market.id, categoryKey: p.categoryKey, title: p.title, description: p.description, priceMinor,
      requiresPurchase: p.requiresPurchase, items, stops, windowKind: p.windowKind, windowEnd, mediaIds: p.mediaIds, publish: p.publish,
      offerFirstTo: p.offerFirstTo ?? null, businessAccountId: p.businessAccountId ?? null, priority: p.priority === true,
    });
  } catch (e) {
    if (e instanceof ErrandError) return errandError(e);
    throw e;
  }
  await afterPosting();
  if (outcome.status === 'open') await onErrandPublished(outcome.errandId);
  redirect(`/${locale}/${marketSlug}/errands/${outcome.errandId}?${outcome.heldForReview ? 'held=1' : outcome.status === 'open' ? 'posted=1' : 'draft=1'}`);

  function errandError(e: ErrandError): PostState {
    const d = e.detail ?? {};
    const values = {
      amount: d.min !== undefined ? fmt(d.min as bigint) : d.max !== undefined ? fmt(d.max as bigint) : '', labels: Array.isArray(d.labels) ? (d.labels as string[]).join(', ') : '',
      kinds: Array.isArray(d.kinds) ? (d.kinds as string[]).map((k) => t(`chat.contactKinds.${k}` as never)).join(', ') : '',
    };
    const field = d.field === 'title' || d.field === 'description' || d.field === 'items' ? (d.field as string) : undefined;
    return { error: t.has(`post.errors.${e.code}`) ? t(`post.errors.${e.code}` as never, values as never) : t('common.error'), ...(field ? { field } : {}) };
  }
}
