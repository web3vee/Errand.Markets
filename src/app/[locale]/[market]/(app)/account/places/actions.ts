'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { parseMarketPhone } from '@/lib/phone';
import { MAX_SAVED_PLACES } from '@/modules/places/domain/places';
import { deleteSavedPlace, PlaceError, savePlace } from '@/modules/places/service';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { defaultDb, requireAccount } from '@/server/context';

export type PlaceFormState = { error?: string } | null;

const Place = z.object({
  label: z.string().max(80),
  serviceAreaId: z.string().uuid(),
  lat: z.number().nullable(), lng: z.number().nullable(), pinSource: z.enum(['area_center', 'device', 'map']),
  landmark: z.string().trim().max(200),
  contactName: z.string().trim().max(60), contactPhone: z.string().trim().max(32),
});

async function save(locale: string, slug: string, id: string | null, raw: unknown, onClash: 'replace' | 'error'): Promise<PlaceFormState> {
  const back = `/${locale}/${slug}/account/places`;
  const { account, market } = await requireAccount(locale, slug, back);
  const t = await getTranslations({ locale });
  const parsed = Place.safeParse(raw);
  if (!parsed.success) return { error: t(parsed.error.issues[0]?.path[0] === 'serviceAreaId' ? 'places.errors.invalid_area' : 'common.error') };
  const p = parsed.data;
  const limit = await hitRateLimit(defaultDb(), `places:${account.id}`, 60, 3600);
  if (!limit.allowed) return { error: t('auth.errors.rate_limited', { minutes: Math.ceil(limit.retryAfterSeconds / 60) }) };
  let phone: string | null = null;
  if (p.contactPhone) {
    const r = parseMarketPhone(p.contactPhone, market.phoneRegions);
    if (!r.ok) return { error: t('post.errors.phone') };
    phone = r.e164;
  }
  try {
    await savePlace(defaultDb(), { userId: account.id, id, onClash, place: { label: p.label, serviceAreaId: p.serviceAreaId, lat: p.lat, lng: p.lng,
      pinSource: p.pinSource, landmark: p.landmark, contactName: p.contactName || null, contactPhoneE164: phone } });
  } catch (e) {
    if (e instanceof PlaceError) return { error: t(`places.errors.${e.code}`, { max: MAX_SAVED_PLACES }) };
    throw e;
  }
  redirect(`${back}?ok=saved`);
}

/** Add a place, or change one (`id`), from the place form. A label already in use is refused. */
export async function savePlaceAction(locale: string, slug: string, id: string | null, _prev: PlaceFormState, form: FormData): Promise<PlaceFormState> {
  let raw: unknown;
  try { raw = JSON.parse(String(form.get('payload') ?? '')); } catch { return { error: (await getTranslations({ locale }))('common.error') }; }
  return save(locale, slug, id, raw, 'error');
}

/** Save one of the recent places from past errands under a name. */
export async function saveRecentPlaceAction(locale: string, slug: string, _prev: PlaceFormState, form: FormData): Promise<PlaceFormState> {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(String(form.get('place') ?? '')) as Record<string, unknown>; } catch { return { error: (await getTranslations({ locale }))('common.error') }; }
  return save(locale, slug, null, { ...raw, label: String(form.get('label') ?? '') }, 'error');
}

export async function deletePlaceAction(locale: string, slug: string, id: string) {
  const { account } = await requireAccount(locale, slug, `/${locale}/${slug}/account/places`);
  await deleteSavedPlace(defaultDb(), account.id, id);
  redirect(`/${locale}/${slug}/account/places?ok=removed`);
}
