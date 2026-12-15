import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { myReferrals } from '@/modules/growth/referrals';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Field, Input, Notice } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { claimInviteAction } from './actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('invite.title') };
}

/** Invite friends (docs/architecture/25): my link, my credit, who I invited; and claiming someone's code. */
export default async function InvitePage({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ code?: string; claimed?: string; error?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/account/invite`);
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const r = await myReferrals(defaultDb(), account.id);
  const p = r.program;
  const base = process.env.NEXT_PUBLIC_APP_URL ?? '';
  const link = `${base}/${locale}/${slug}/invite/${r.code}`;
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`/${locale}/${slug}/account`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('invite.title')}</h1>
      {sp.claimed ? <div className="mt-4"><Notice tone="success">{t('invite.claimed')}</Notice></div> : null}
      {sp.error ? <div className="mt-4"><Notice tone="danger">{t.has(`invite.errors.${sp.error}`) ? t(`invite.errors.${sp.error}` as never) : t('common.error')}</Notice></div> : null}

      <section className="mt-6 rounded-md border border-line p-4" data-testid="credit">
        <p className="text-small text-ink-3">{t('invite.creditLabel')}</p>
        <p className="text-h2 tabular-nums">{money(market, r.creditMinor)}</p>
        <p className="mt-1 text-small text-ink-2">{t('invite.creditHelp')}</p>
      </section>

      {p?.active ? (
        <section className="mt-8" aria-labelledby="share">
          <h2 id="share" className="text-h3">{t('invite.shareTitle')}</h2>
          <p className="mt-2 text-body text-ink-2">
            {p.rewardMinor ? t('invite.shareLead', { amount: money(market, p.rewardMinor) }) : t('invite.shareLeadNoReward')}
            {p.runnerBonusMinor ? ` ${t('invite.runnerLead', { amount: money(market, p.runnerBonusMinor), count: p.runnerErrands })}` : ''}
          </p>
          <p className="mt-4 text-small text-ink-3">{t('invite.yourCode')}</p>
          <p className="font-mono text-h2 tracking-wider" data-testid="my-code">{r.code}</p>
          <p className="mt-3 text-small text-ink-3">{t('invite.yourLink')}</p>
          <Input readOnly value={link} aria-label={t('invite.yourLink')} data-testid="my-link" className="font-mono" />
          <p className="mt-2 text-small text-ink-3">{t('invite.limit', { max: p.maxPerReferrer })}</p>
        </section>
      ) : <p className="mt-8 text-body text-ink-2">{t('invite.off')}</p>}

      {r.invitedBy ? (
        <p className="mt-8 text-small text-ink-2" data-testid="invited-by">
          {r.invitedBy.rewardedAt ? t('invite.invitedByDone', { name: r.invitedBy.name ?? '' }) : t('invite.invitedBy', { name: r.invitedBy.name ?? '' })}
        </p>
      ) : r.canClaim ? (
        <section className="mt-8 rounded-md border border-line p-4" aria-labelledby="claim">
          <h2 id="claim" className="text-h3">{t('invite.claimTitle')}</h2>
          <form action={claimInviteAction.bind(null, locale, slug)} className="mt-3 flex flex-col gap-3">
            <Field id="code" label={t('invite.codeLabel')} hint={t('invite.claimHelp')}>
              <Input id="code" name="code" required minLength={6} maxLength={20} defaultValue={sp.code ?? ''} autoCapitalize="characters" autoComplete="off" />
            </Field>
            <span><SubmitButton>{t('invite.claim')}</SubmitButton></span>
          </form>
        </section>
      ) : null}

      {r.invited.length > 0 ? (
        <section className="mt-10" aria-labelledby="invited">
          <h2 id="invited" className="text-h3">{t('invite.invitedTitle')}</h2>
          <ul className="mt-3 border-b border-line" data-testid="invited">
            {r.invited.map((x) => (
              <li key={x.referredId} className="flex items-center justify-between gap-3 border-t border-line py-3 text-small">
                <span className="min-w-0">
                  <span className="block font-medium text-ink">{x.name ?? t('invite.someone')}</span>
                  <span className="block text-ink-3">{format.dateTime(x.createdAt, { dateStyle: 'medium', timeZone: market.timezone })}</span>
                </span>
                <Badge tone={x.customerRewardedAt || x.runnerRewardedAt ? 'accent' : 'neutral'}>{t(x.customerRewardedAt || x.runnerRewardedAt ? 'invite.rewarded' : 'invite.waiting')}</Badge>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Container>
  );
}
