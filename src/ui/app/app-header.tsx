import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { adminScope, hasActiveRole, type AdminPermission } from '@/modules/identity/domain/policy';
import type { Account } from '@/modules/identity/service';
import { Logo } from '@/ui/brand/logo';
import { Avatar } from '@/ui/primitives/avatar';
import { Container } from '@/ui/primitives/container';
import { signOutAction } from './sign-out-action';
import { LanguageSwitcher } from '@/ui/i18n/language-switcher';
import { Dropdown } from '@/ui/primitives/dropdown';

export async function AppHeader({ locale, marketSlug, marketName, account, sandbox, unread = 0, unreadChats = 0, unreadSupport = 0, languages = [], openAlerts = 0 }: {
  locale: string; marketSlug: string; marketName: string; account: Account | null; sandbox: boolean; unread?: number; unreadChats?: number; unreadSupport?: number;
  /** Staff alerts (32) the admin may see that are open (counted in the admin area only). */
  openAlerts?: number;
  /** The market's UI languages; a switcher shows when there is more than one. */
  languages?: string[];
}) {
  const t = await getTranslations();
  const base = `/${locale}/${marketSlug}`;
  const can = (p: AdminPermission) => { if (!account) return false; const s = adminScope(account.roles, account.adminGrants, p); return s === 'all' || s.length > 0; };
  const isOps = can('ops'), isFinance = can('finance'), isSupport = can('support'), isConfig = can('config');
  const isRunner = account ? hasActiveRole(account.roles, 'runner') : false;
  const link = 'inline-flex min-h-11 items-center rounded-md px-3 text-small font-medium text-ink-2 hover:bg-sunken hover:text-ink';
  const approved = account?.runner?.kycStatus === 'approved';
  const pill = (n: number, testId: string) => <span className="ms-1.5 inline-flex min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-micro text-accent-ink" aria-hidden data-testid={testId}>{n}</span>;
  const badge = unread ? pill(unread, 'unread-count') : null;
  const chatBadge = unreadChats ? pill(unreadChats, 'unread-chats') : null;
  const supportBadge = unreadSupport ? pill(unreadSupport, 'unread-support') : null;
  const alertsBadge = openAlerts ? pill(openAlerts, 'open-alerts') : null;
  const links: { href: string; label: string; aria?: string; badge?: React.ReactNode; lead?: React.ReactNode }[] = account ? [
    { href: `${base}/errands`, label: t('nav.myErrands') },
    ...(isRunner ? [{ href: `${base}/${approved ? 'runner/errands' : 'runner/verify'}`, label: t('nav.findErrands') }] : []),
    ...(isRunner && approved ? [{ href: `${base}/runner/jobs`, label: t('nav.myJobs') }, { href: `${base}/runner/earnings`, label: t('earnings.nav') }] : []),
    { href: `${base}/messages`, label: t('nav.messages'), aria: unreadChats ? t('nav.messagesCount', { count: unreadChats }) : undefined, badge: chatBadge },
    { href: `${base}/notifications`, label: t('nav.notifications'), aria: unread ? t('nav.notificationsCount', { count: unread }) : undefined, badge },
    { href: `${base}/support`, label: t('nav.help'), aria: unreadSupport ? t('nav.helpCount', { count: unreadSupport }) : undefined, badge: supportBadge },
    { href: `${base}/account`, label: t('nav.account'), lead: <Avatar mediaId={account.avatarMediaId} name={account.displayName} size="sm" className="me-2 size-6" /> },
    ...(isOps ? [{ href: `/${locale}/admin/runners`, label: t('nav.admin') }, { href: `/${locale}/admin/errands`, label: t('adminErrands.nav') }, { href: `/${locale}/admin/disputes`, label: t('adminDisputes.nav') }, { href: `/${locale}/admin/watchlist`, label: t('watchlist.nav') }, { href: `/${locale}/admin/pricing`, label: t('adminPricing.nav') }] : []),
    ...(isSupport ? [{ href: `/${locale}/admin/support`, label: t('adminSupport.nav') }, { href: `/${locale}/admin/reports`, label: t('adminReports.nav') }] : []),
    ...(isOps || isSupport ? [{ href: `/${locale}/admin/safety`, label: t('adminSafety.nav') }] : []),
    ...(isOps || isFinance ? [{ href: `/${locale}/admin/health`, label: t('adminHealth.nav') }] : []),
    ...(isFinance ? [{ href: `/${locale}/admin/payouts`, label: t('adminPayouts.nav') }, { href: `/${locale}/admin/refunds`, label: t('adminRefunds.nav') }, { href: `/${locale}/admin/business`, label: t('adminBusiness.nav') }, { href: `/${locale}/admin/promos`, label: t('adminPromos.nav') }] : []),
    ...(isConfig ? [{ href: `/${locale}/admin/setup`, label: t('adminSetup.nav') }] : []),
    ...(isOps || isFinance || isSupport || isConfig ? [{ href: `/${locale}/admin/alerts`, label: t('adminAlerts.nav'), aria: openAlerts ? t('adminAlerts.navCount', { count: openAlerts }) : undefined, badge: alertsBadge }] : []),
  ] : [];
  return (
    <header className="border-b border-line print:hidden">
      {sandbox ? <p className="bg-sunken py-1.5 text-center text-micro text-ink-2">{t('sandbox.banner')}</p> : null}
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:start-4 focus:top-2 focus:z-50 focus:rounded-md focus:bg-ink focus:px-4 focus:py-3 focus:text-bg">{t('nav.skipToContent')}</a>
      <Container className="flex min-h-16 flex-wrap items-center justify-between gap-2 py-2">
        <Link href={base} aria-label={t('brand.name')} className="-ms-1 inline-flex min-h-11 items-center rounded-md px-1"><Logo /></Link>
        {account ? (
          <>
            {/* Desktop: inline links. Phone: <details> menu (works without JavaScript; closes on outside tap when hydrated). */}
            <nav aria-label={t('nav.label')} className="hidden flex-wrap items-center gap-1 lg:flex">
              <span className="px-2 text-small text-ink-3">{marketName}</span>
              {links.map((l) => <Link key={l.href} href={l.href} className={link} aria-label={l.aria}>{l.lead}{l.label}{l.badge}</Link>)}
              <form action={signOutAction.bind(null, locale, marketSlug)}><button type="submit" className={link}>{t('nav.signOut')}</button></form>
              <LanguageSwitcher languages={languages} current={locale} label={t('nav.language')} />
            </nav>
            <Dropdown className="group relative lg:hidden">
              <summary className={`${link} gap-2`} aria-label={unread || unreadChats || unreadSupport ? t('nav.menuUnread', { count: unread + unreadChats + unreadSupport }) : t('nav.menu')}>
                {t('nav.menu')}{unread || unreadChats || unreadSupport ? <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-micro text-accent-ink" aria-hidden>{unread + unreadChats + unreadSupport}</span> : null}
              </summary>
              <nav aria-label={t('nav.label')} className="absolute end-0 z-30 mt-2 flex w-64 flex-col rounded-md border border-line bg-surface p-1 shadow-[0_8px_24px_-12px_rgb(0_0_0/0.25)]">
                <span className="px-3 py-2 text-micro text-ink-3">{marketName}</span>
                {links.map((l) => <Link key={l.href} href={l.href} className={`${link} justify-between`} aria-label={l.aria}><span className="inline-flex items-center">{l.lead}{l.label}</span>{l.badge}</Link>)}
                <form action={signOutAction.bind(null, locale, marketSlug)}><button type="submit" className={`${link} w-full`}>{t('nav.signOut')}</button></form>
                <LanguageSwitcher languages={languages} current={locale} label={t('nav.language')} className="border-t border-line px-1 pt-1" />
              </nav>
            </Dropdown>
          </>
        ) : (
          <div className="flex items-center gap-2">
            <LanguageSwitcher languages={languages} current={locale} label={t('nav.language')} compact />
            <span className="text-small text-ink-3">{marketName}</span>
          </div>
        )}
      </Container>
    </header>
  );
}
