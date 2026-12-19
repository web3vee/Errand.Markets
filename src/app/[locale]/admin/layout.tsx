import { NextIntlClientProvider } from 'next-intl';
import { getMessages, getTranslations, setRequestLocale } from 'next-intl/server';
import type { ReactNode } from 'react';
import { defaultDb, getMarketById, requireAnyAdmin } from '@/server/context';
import { adminScope } from '@/modules/identity/domain/policy';
import { openAlertCount } from '@/modules/alerts/service';
import { AppHeader } from '@/ui/app/app-header';
import { authMode } from '@/server/auth';

export const dynamic = 'force-dynamic';

/** Admin area. Every page and action re-checks permissions server-side; RLS scopes the data. */
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: { template: `%s · ${t('brand.name')}`, default: t('brand.name') }, robots: { index: false, follow: false } };
}

export default async function AdminLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { account } = await requireAnyAdmin();
  const own = await getMarketById(account.marketId);
  const t = await getTranslations();
  const messages = (await getMessages()) as Record<string, unknown>;
  // Staff alerts (32) this admin may see, for the count in the header.
  const scope = (p: 'ops' | 'support' | 'finance' | 'config') => adminScope(account.roles, account.adminGrants, p);
  const openAlerts = await openAlertCount(defaultDb(), { ops: scope('ops'), support: scope('support'), finance: scope('finance'), config: scope('config') });
  return (
    <NextIntlClientProvider locale={locale} messages={{ admin: messages.admin, common: messages.common, chat: messages.chat, support: messages.support }}>
      <AppHeader locale={locale} marketSlug={own?.slug ?? ''} marketName={t('admin.title')} account={account} sandbox={authMode() === 'local'} openAlerts={openAlerts} />
      <main id="main" className="pb-24">{children}</main>
    </NextIntlClientProvider>
  );
}
