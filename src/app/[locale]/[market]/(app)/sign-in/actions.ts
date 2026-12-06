'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { localized } from '@/lib/localized-text';
import { parseMarketPhone } from '@/lib/phone';
import { safeNextPath } from '@/modules/identity/domain/policy';
import { auth, authMode } from '@/server/auth';
import { AppAuth } from '@/server/auth/app';
import { verifyGoogleIdToken } from '@/server/auth/google';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { clientIp, defaultDb, requireMarket } from '@/server/context';
import { clearOtpFlow, getOtpFlow, setOtpFlow } from '@/server/flow-cookie';
import { limitCodeChecks, sendPhoneCode } from '@/server/otp';
import { finishSignIn, googleSignInEnabled } from '@/server/sign-in';

export type FormState = { error?: string; values?: Record<string, string> } | null;

export async function startSignIn(locale: string, marketSlug: string, _prev: FormState, form: FormData): Promise<FormState> {
  const market = await requireMarket(marketSlug);
  const t = await getTranslations({ locale });
  const raw = String(form.get('phone') ?? '');
  const parsed = parseMarketPhone(raw, market.phoneRegions);
  if (!parsed.ok) {
    return { error: parsed.reason === 'wrong_country' ? t('auth.errors.wrong_country', { market: localized(market.name, locale) }) : t('auth.errors.invalid_phone'), values: { phone: raw } };
  }
  const err = await sendPhoneCode(locale, marketSlug, parsed.e164, 'sign_in');
  if (err) return { error: err, values: { phone: raw } };
  await setOtpFlow({ phone: parsed.e164, market: marketSlug, next: safeNextPath(String(form.get('next') ?? ''), locale), purpose: 'sign_in' });
  redirect(`/${locale}/${marketSlug}/sign-in/verify`);
}

export async function resendCode(locale: string, marketSlug: string, _prev: FormState): Promise<FormState> {
  const flow = await getOtpFlow('sign_in');
  const t = await getTranslations({ locale });
  if (!flow || flow.market !== marketSlug) return { error: t('auth.errors.session_expired') };
  const err = await sendPhoneCode(locale, marketSlug, flow.phone, 'sign_in');
  return err ? { error: err } : null;
}

export async function verifySignIn(locale: string, marketSlug: string, _prev: FormState, form: FormData): Promise<FormState> {
  const t = await getTranslations({ locale });
  const flow = await getOtpFlow('sign_in');
  if (!flow || flow.market !== marketSlug) return { error: t('auth.errors.session_expired') };
  const code = String(form.get('code') ?? '').replace(/\D/g, '');
  const limited = await limitCodeChecks(locale, flow.phone);
  if (limited) return { error: limited };

  const res = await auth().verifyOtp(flow.phone, code);
  if (!res.ok) return { error: t(`auth.errors.${res.error}`) };
  await clearOtpFlow();
  redirect(await finishSignIn(res.session, locale, marketSlug, flow.next));
}

/** "Continue with Google" in local mode: the labelled sandbox stand-in page. */
export async function startGoogleSignIn(locale: string, marketSlug: string, next: string | null): Promise<void> {
  await requireMarket(marketSlug);
  if (!googleSignInEnabled() || authMode() !== 'local') redirect(`/${locale}/${marketSlug}/sign-in`);
  const safeNext = safeNextPath(next, locale);
  redirect(`/${locale}/${marketSlug}/sign-in/google-sandbox?${new URLSearchParams(safeNext ? { next: safeNext } : {})}`);
}

/**
 * "Continue with Google" in Firebase mode: the browser signed in with Google through Firebase and sends
 * the ID token. Verified here (signature, audience, expiry, revocation, Google + verified email) before
 * anyone is signed in. Rate limited per IP.
 */
export async function finishGoogleSignIn(locale: string, marketSlug: string, next: string | null, idToken: string): Promise<{ error: string } | void> {
  const t = await getTranslations({ locale });
  await requireMarket(marketSlug);
  if (!googleSignInEnabled() || authMode() !== 'firebase') return { error: t('auth.google.failed') };
  const limit = await hitRateLimit(defaultDb(), `google:ip:${await clientIp()}`, 30, 3600);
  if (!limit.allowed) return { error: t('auth.errors.rate_limited', { minutes: Math.max(1, Math.ceil(limit.retryAfterSeconds / 60)) }) };
  const check = await verifyGoogleIdToken(String(idToken ?? ''));
  if (!check.ok) return { error: t(check.reason === 'email_unverified' || check.reason === 'no_email' ? 'auth.google.noEmail' : 'auth.google.failed') };
  const session = await auth().signInWithGoogle(check.identity);
  redirect(await finishSignIn(session, locale, marketSlug, safeNextPath(next, locale)));
}

const SandboxGoogle = z.object({ email: z.string().trim().toLowerCase().email().max(254), name: z.string().trim().max(60) });

/** SANDBOX ONLY: completes the Google stand-in. Refused outside local auth mode. */
export async function sandboxGoogleSignIn(locale: string, marketSlug: string, next: string | null, _prev: FormState, form: FormData): Promise<FormState> {
  const t = await getTranslations({ locale });
  if (authMode() !== 'local') return { error: t('common.error') };
  const parsed = SandboxGoogle.safeParse({ email: form.get('email'), name: form.get('name') ?? '' });
  if (!parsed.success) return { error: t('auth.google.sandboxInvalidEmail'), values: { email: String(form.get('email') ?? ''), name: String(form.get('name') ?? '') } };
  const session = await new AppAuth('local').sandboxGoogleSignIn(parsed.data.email, parsed.data.name || null);
  redirect(await finishSignIn(session, locale, marketSlug, safeNextPath(next, locale)));
}
