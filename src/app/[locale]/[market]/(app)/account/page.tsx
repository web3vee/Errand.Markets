import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { parseMarketPhone } from '@/lib/phone';
import { profileCompleteness } from '@/modules/identity/domain/completeness';
import { hasActiveRole } from '@/modules/identity/domain/policy';
import { requireAccount } from '@/server/context';
import { IconArrow } from '@/ui/icons';
import { Avatar } from '@/ui/primitives/avatar';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { PhotoControl } from '@/ui/profile/photo-control';
import { saveName } from '../onboarding/actions';
import { NameForm } from '../onboarding/name-form';
import { becomeRunnerAction } from '../runner/actions';
import { removePhotoAction, setPhotoAction } from './photo-actions';
import { localized } from '@/lib/localized-text';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('account.title') };
}

export default async function AccountPage({ params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/account`);
  const t = await getTranslations();
  const format = await getFormatter();
  const phone = account.phoneE164 ? parseMarketPhone(account.phoneE164, market.phoneRegions) : null;
  const addPhone = (next: string) => `/${locale}/${slug}/account/phone?next=${encodeURIComponent(next)}`;
  const activeRoles = account.roles.filter((r) => r.status === 'active' && ['customer', 'runner', 'admin'].includes(r.role));
  const isRunner = hasActiveRole(account.roles, 'runner');
  const row = 'grid gap-1 border-t border-line py-4 first:border-t-0 sm:grid-cols-[10rem_1fr] sm:gap-6';
  const r = account.runner;
  const strength = isRunner && r ? profileCompleteness({
    hasPhoto: !!account.avatarMediaId, bio: r.bio, areaCount: r.serviceAreaIds.length, skillCount: r.skillIds.length,
    emergencyContactName: r.emergencyContactName, emergencyContactPhone: r.emergencyContactPhone,
  }) : null;
  const shortcuts = [
    { href: `/${locale}/${slug}/account/runners`, label: t('rehire.listTitle') },
    { href: `/${locale}/${slug}/account/places`, label: t('places.title') },
    { href: `/${locale}/${slug}/account/business`, label: t('business.listTitle') },
    { href: `/${locale}/${slug}/notifications/settings`, label: t('notifySettings.title') },
    { href: `/${locale}/${slug}/account/invite`, label: t('invite.title') },
  ];
  return (
    <Container className="max-w-[48rem] py-10 sm:py-14">
      <h1 className="sr-only">{t('account.title')}</h1>
      <header className="flex flex-col gap-5 sm:flex-row sm:items-center" data-testid="account-header">
        <Avatar mediaId={account.avatarMediaId} name={account.displayName} size="xl" />
        <div className="min-w-0">
          <p className="text-small text-ink-3" aria-hidden>{t('account.title')}</p>
          <p className="text-h1 break-words">{account.displayName}</p>
          <p className="mt-1 text-small text-ink-2">
            {t('account.memberSince', { date: format.dateTime(account.createdAt, { month: 'long', year: 'numeric', timeZone: market.timezone }) })}
            {' · '}{localized(market.name, locale)}
          </p>
          <ul className="mt-3 flex flex-wrap gap-2" aria-label={t('account.roles')}>
            {activeRoles.map((x) => <li key={x.role}><Badge tone={x.role === 'runner' ? 'accent' : 'neutral'}>{t(`account.roleNames.${x.role}`)}</Badge></li>)}
          </ul>
        </div>
      </header>

      <section aria-labelledby="profile-h" className="mt-12">
        <h2 id="profile-h" className="text-h3">{t('account.profileTitle')}</h2>
        <div className="mt-4 rounded-lg border border-line bg-surface px-4 sm:px-6">
          <div className={row}>
            <p className="text-small text-ink-3">{t('profilePhoto.label')}</p>
            <PhotoControl mediaId={account.avatarMediaId} name={account.displayName} showAvatar={false}
              setPhoto={setPhotoAction.bind(null, locale, slug)} removePhoto={removePhotoAction.bind(null, locale, slug)} />
          </div>
          <div className={row}>
            <p className="text-small text-ink-3">{t('account.name')}</p>
            <div className="max-w-[28rem]"><NameForm action={saveName.bind(null, locale, slug)} initial={account.displayName} submitLabel={t('account.save')} compact /></div>
          </div>
        </div>
      </section>

      <section aria-labelledby="contact-h" className="mt-10">
        <h2 id="contact-h" className="text-h3">{t('account.contactTitle')}</h2>
        <dl className="mt-4 rounded-lg border border-line bg-surface px-4 sm:px-6">
          <div className={row}>
            <dt className="text-small text-ink-3">{t('account.phone')}</dt>
            {phone ? <dd dir="ltr" className="text-start">{phone.ok ? phone.international : account.phoneE164}</dd> : (
              <dd className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="text-ink-3">{t('account.phoneMissing')}</span>
                <Link href={addPhone(`/${locale}/${slug}/account`)} className="inline-flex min-h-11 items-center underline">{t('account.addPhone')}</Link>
              </dd>
            )}
          </div>
          {account.email ? <div className={row}><dt className="text-small text-ink-3">{t('account.email')}</dt><dd dir="ltr" className="text-start break-all">{account.email}</dd></div> : null}
          <div className={row}><dt className="text-small text-ink-3">{t('account.market')}</dt><dd>{localized(market.name, locale)} · {market.currency.code}</dd></div>
        </dl>
      </section>

      <section aria-labelledby="runner-h" className="mt-10">
        {isRunner && r ? (
          <div className="rounded-lg border border-line bg-surface p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="runner-h" className="text-h3">{t('account.runnerStatusTitle')}</h2>
              <Badge tone={r.kycStatus === 'approved' ? 'accent' : 'neutral'}>{t(`statuses.${r.kycStatus}` as never)}</Badge>
            </div>
            {strength ? (
              <div className="mt-4" data-testid="account-strength">
                <div className="flex items-baseline justify-between gap-3 text-small">
                  <span className="text-ink-2">{t('runnerOnboarding.completeness.title')}</span>
                  <span className="tabular-nums text-ink-3">{t('runnerOnboarding.completeness.progress', { done: strength.done, total: strength.total })}</span>
                </div>
                <div className="mt-2 h-1.5 rounded-full bg-sunken" aria-hidden><div className="h-1.5 rounded-full bg-accent" style={{ width: `${strength.percent}%` }} /></div>
              </div>
            ) : null}
            <div className="mt-5 flex flex-wrap gap-3">
              <Button asChild variant="secondary"><Link href={`/${locale}/${slug}/runner/verify`}>{t(`runnerOnboarding.status.${r.kycStatus}.title` as never)}</Link></Button>
              <Button asChild variant="ghost"><Link href={`/${locale}/${slug}/runner/profile`}>{t('account.manageRunner')}</Link></Button>
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-line bg-surface p-5 sm:p-6">
            <h2 id="runner-h" className="text-h3">{t('account.runnerCtaTitle')}</h2>
            <p className="mt-2 text-body text-ink-2">{t('account.runnerCtaBody')}</p>
            {account.phoneE164 ? (
              <form action={becomeRunnerAction.bind(null, locale, slug)} className="mt-5">
                <Button type="submit" variant="ink">{t('account.runnerCta')}</Button>
              </form>
            ) : (
              <>
                <p className="mt-2 text-small text-ink-3">{t('account.runnerNeedsPhone')}</p>
                <Button asChild variant="ink" className="mt-5"><Link href={addPhone(`/${locale}/${slug}/account`)}>{t('account.addPhone')}</Link></Button>
              </>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="shortcuts-h" className="mt-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="shortcuts-h" className="text-h3">{t('account.shortcutsTitle')}</h2>
          <Button asChild><Link href={`/${locale}/${slug}/errands/new`}>{t('account.postCta')}</Link></Button>
        </div>
        <ul className="mt-4 grid gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-2">
          {shortcuts.map((x) => (
            <li key={x.href}>
              <Link href={x.href} className="flex min-h-14 items-center justify-between gap-3 bg-surface px-4 text-body font-medium hover:bg-sunken sm:px-6">
                {x.label}<IconArrow className="text-ink-3" />
              </Link>
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="data-h" className="mt-12 border-t border-line pt-6">
        <h2 id="data-h" className="text-h3">{t('account.dataTitle')}</h2>
        <p className="mt-2 text-body text-ink-2">{t('account.dataBody')}</p>
        <div className="mt-4 flex flex-wrap gap-3">
          {/* A file download, not a page: a plain link so the browser saves it. */}
          <Button asChild variant="secondary"><a href={`/${locale}/${slug}/account/export`} download>{t('account.downloadData')}</a></Button>
          <Button asChild variant="ghost"><Link href={`/${locale}/${slug}/account/delete`}>{t('account.deleteAccount')}</Link></Button>
        </div>
        <p className="mt-4 text-small text-ink-3">
          <Link href={`/${locale}/${slug}/privacy`} className="underline">{t('legal.privacyTitle')}</Link>
          {' · '}
          <Link href={`/${locale}/${slug}/terms`} className="underline">{t('legal.termsTitle')}</Link>
        </p>
      </section>
    </Container>
  );
}
