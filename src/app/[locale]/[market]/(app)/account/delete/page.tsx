import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { deletionBlockers, type DeletionBlocker } from '@/modules/identity/deletion';
import { defaultDb, requireAccount } from '@/server/context';
import { Container } from '@/ui/primitives/container';
import { deleteAccountAction } from './actions';
import { DeleteAccountForm } from './form';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('accountDelete.title') };
}

/** Where each blocker is sorted out. */
const FIX: Record<DeletionBlocker, string | null> = {
  open_errands: '/errands', active_jobs: '/runner/jobs', refunds_pending: '/support', chargebacks_open: '/support',
  payout_in_flight: '/runner/earnings', earnings_unpaid: '/runner/earnings', admin_access: null,
};

export default async function DeleteAccountPage({ params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account } = await requireAccount(locale, slug, `/${locale}/${slug}/account/delete`, { allowNoName: true });
  const t = await getTranslations('accountDelete');
  const blockers = await deletionBlockers(defaultDb(), account.id);
  const base = `/${locale}/${slug}`;
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`${base}/account`} className="inline-flex min-h-11 items-center text-small underline">{t('back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('title')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('intro')}</p>
      <p className="mt-3 text-body text-ink-2">
        {t.rich('exportFirst', { link: (c) => <a href={`${base}/account/export`} className="underline">{c}</a> })}
      </p>

      {blockers.length ? (
        <section aria-labelledby="blocked-h" className="mt-8 rounded-lg border border-line bg-surface p-6">
          <h2 id="blocked-h" className="text-h3">{t('blockedTitle')}</h2>
          <ul className="mt-3 flex flex-col gap-3">
            {blockers.map((b) => (
              <li key={b} className="text-body">
                {t(`blockers.${b}`)}{' '}
                {FIX[b] ? <Link href={`${base}${FIX[b]}`} className="underline">{t(`fix.${b}`)}</Link> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <>
          <section aria-labelledby="gone-h" className="mt-8">
            <h2 id="gone-h" className="text-h3">{t('goneTitle')}</h2>
            <ul className="mt-3 list-disc ps-5 text-body text-ink-2">
              {(['details', 'signIn', 'addresses', 'bank', 'notifications'] as const).map((k) => <li key={k}>{t(`gone.${k}`)}</li>)}
            </ul>
          </section>
          <section aria-labelledby="kept-h" className="mt-8">
            <h2 id="kept-h" className="text-h3">{t('keptTitle')}</h2>
            <p className="mt-2 text-body text-ink-2">{t('keptIntro')}</p>
            <ul className="mt-3 list-disc ps-5 text-body text-ink-2">
              {(['money', 'errands', 'messages', 'identity'] as const).map((k) => <li key={k}>{t(`kept.${k}`)}</li>)}
            </ul>
            <p className="mt-3 text-small text-ink-3">
              {t.rich('privacyLink', { link: (c) => <Link href={`${base}/privacy`} className="underline">{c}</Link> })}
            </p>
          </section>
          <section className="mt-10 border-t border-line pt-6">
            <DeleteAccountForm action={deleteAccountAction.bind(null, locale, slug)} />
          </section>
        </>
      )}
    </Container>
  );
}
