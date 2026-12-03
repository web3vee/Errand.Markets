import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { routing } from '@/i18n/routing';
import { marketSource } from '@/modules/markets/source';
import { getMarketView, listMarketViews } from '@/modules/markets/view';
import { LegalPage } from '@/ui/legal/legal-page';

type Params = { locale: string; market: string };

export const dynamicParams = false;
export async function generateStaticParams() {
  const markets = await marketSource().list();
  return routing.locales.flatMap((locale) => markets.map((m) => ({ locale, market: m.slug })));
}

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { locale, market } = await params;
  const t = await getTranslations({ locale });
  return { title: `${t('legal.privacyTitle')} · ${t('brand.name')}`, alternates: { canonical: `/${locale}/${market}/privacy` } };
}

export default async function Page({ params }: { params: Promise<Params> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const market = await getMarketView(slug, locale);
  if (!market) notFound();
  return <LegalPage kind="privacy" locale={locale} market={market} markets={await listMarketViews(locale)} />;
}

export const revalidate = 300;
