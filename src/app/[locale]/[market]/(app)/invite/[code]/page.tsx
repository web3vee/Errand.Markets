import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { inviteFor } from '@/modules/growth/referrals';
import { currentAccount, defaultDb, requireMarket } from '@/server/context';
import { money } from '@/server/format';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('invite.landingTitle'), robots: { index: false } };
}

/** Someone shared their invite link (docs/architecture/23). Sign in, then claim the code on the invite page. */
export default async function InviteLanding({ params }: { params: Promise<{ locale: string; market: string; code: string }> }) {
  const { locale, market: slug, code: raw } = await params;
  setRequestLocale(locale);
  const market = await requireMarket(slug);
  const invite = await inviteFor(defaultDb(), market.id, raw);
  if (!invite) notFound();
  const t = await getTranslations();
  const account = await currentAccount();
  const target = `/${locale}/${slug}/account/invite?code=${invite.code}`;
  const href = account ? target : `/${locale}/${slug}/sign-in?next=${encodeURIComponent(target)}`;
  return (
    <Container className="max-w-[36rem] py-14" data-testid="invite-landing">
      <h1 className="text-h1">{invite.firstName ? t('invite.landingFrom', { name: invite.firstName }) : t('invite.landingTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">
        {invite.rewardMinor ? t('invite.landingReward', { amount: money(market, invite.rewardMinor) }) : t('invite.landingLead')}
      </p>
      <p className="mt-2 text-small text-ink-3">{t('invite.landingRules')}</p>
      <Button asChild size="lg" className="mt-8"><Link href={href}>{t('invite.landingCta')}</Link></Button>
    </Container>
  );
}
