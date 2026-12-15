'use server';

import { redirect } from 'next/navigation';
import { claimReferral, ReferralError } from '@/modules/growth/referrals';
import { defaultDb, requireVerifiedPhone } from '@/server/context';

export async function claimInviteAction(locale: string, slug: string, form: FormData) {
  const path = `/${locale}/${slug}/account/invite`;
  const { account } = await requireVerifiedPhone(locale, slug, path);
  let q = '?claimed=1';
  try {
    await claimReferral(defaultDb(), account.id, String(form.get('code') ?? '').slice(0, 20));
  } catch (e) {
    if (!(e instanceof ReferralError)) throw e;
    q = `?error=${encodeURIComponent(e.code)}`;
  }
  redirect(`${path}${q}`);
}
