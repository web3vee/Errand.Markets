'use server';

import { revalidatePath } from 'next/cache';
import { getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { ProfileError, removeProfilePhoto, setProfilePhoto } from '@/modules/identity/profile';
import { defaultDb, requireAccount } from '@/server/context';

export type PhotoState = { error?: string } | null;

/** Make an uploaded avatar (POST /api/media, kind "avatar") the profile photo. */
export async function setPhotoAction(locale: string, marketSlug: string, mediaId: string): Promise<PhotoState> {
  const { account } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/account`);
  const t = await getTranslations({ locale });
  if (!z.string().uuid().safeParse(mediaId).success) return { error: t('profilePhoto.errors.upload_failed') };
  try {
    await setProfilePhoto(defaultDb(), account.id, mediaId);
  } catch (e) {
    if (e instanceof ProfileError) return { error: t('profilePhoto.errors.upload_failed') };
    throw e;
  }
  revalidatePath(`/${locale}/${marketSlug}`, 'layout');
  return null;
}

export async function removePhotoAction(locale: string, marketSlug: string): Promise<PhotoState> {
  const { account } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/account`);
  await removeProfilePhoto(defaultDb(), account.id);
  revalidatePath(`/${locale}/${marketSlug}`, 'layout');
  return null;
}
