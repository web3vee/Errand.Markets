import 'server-only';
import { ensureUser } from '@/modules/identity/service';
import type { Session } from './auth';
import { defaultDb, requireMarket } from './context';

export { googleSignInEnabled } from './auth/google';

/**
 * After any verified sign-in (phone or Google): make sure the account exists, then decide where to go.
 * Google accounts are created in the market they signed in from, with their Google name, and no phone.
 */
export async function finishSignIn(session: Session, locale: string, marketSlug: string, next: string | null): Promise<string> {
  const market = await requireMarket(marketSlug);
  const user = await ensureUser(defaultDb(), {
    authUserId: session.userId, phoneE164: session.phoneE164, email: session.email, displayName: session.name, marketId: market.id, locale,
  });
  const target = next ?? `/${locale}/${marketSlug}/account`;
  return user.displayName ? target : `/${locale}/${marketSlug}/onboarding?next=${encodeURIComponent(target)}`;
}
