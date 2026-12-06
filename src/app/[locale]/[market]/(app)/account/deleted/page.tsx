import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Container } from '@/ui/primitives/container';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('accountDelete.doneTitle') };
}

/** Shown after deleting an account (the person is signed out by then). */
export default async function AccountDeleted({ params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('accountDelete');
  return (
    <Container className="max-w-[30rem] py-14">
      <h1 className="text-h1">{t('doneTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('doneBody')}</p>
      <p className="mt-6"><Link href={`/${locale}/${slug}`} className="inline-flex min-h-11 items-center underline">{t('home')}</Link></p>
    </Container>
  );
}
