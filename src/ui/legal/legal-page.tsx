import { getTranslations } from 'next-intl/server';
import type { MarketView } from '@/modules/markets/view';
import { Container } from '@/ui/primitives/container';
import { SiteFooter } from '@/ui/home/site-footer';
import { SiteHeader } from '@/ui/home/site-header';

/**
 * Terms of Service and Privacy Policy. The text lives in messages/<language>.json under `legal`
 * (one title + body per section; blank lines split paragraphs) and is the same in every market.
 * DRAFT: shown with a "for legal review" notice until a lawyer approves it (docs/architecture/14).
 */
export const LEGAL_UPDATED = '2026-12-03';
export const PRIVACY_SECTIONS = ['who', 'collect', 'use', 'share', 'where', 'keep', 'rights', 'security', 'age', 'changes'] as const;
export const TERMS_SECTIONS = ['about', 'accounts', 'errands', 'runners', 'payments', 'conduct', 'ratings', 'liability', 'ending', 'law', 'changes', 'contact'] as const;

export async function LegalPage({ kind, locale, market, markets }: {
  kind: 'privacy' | 'terms'; locale: string; market: MarketView & { formatLocale?: string }; markets: MarketView[];
}) {
  const t = await getTranslations('legal');
  const sections = kind === 'privacy' ? PRIVACY_SECTIONS : TERMS_SECTIONS;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${LEGAL_UPDATED}T00:00:00Z`));
  return (
    <>
      <SiteHeader locale={locale} market={market} markets={markets} />
      <main id="main">
        <Container className="max-w-[44rem] py-14">
          <h1 className="text-h1">{t(kind === 'privacy' ? 'privacyTitle' : 'termsTitle')}</h1>
          <p className="mt-2 text-small text-ink-3">{t('updated', { date })}</p>
          <p role="note" className="mt-6 rounded-md border border-line-strong bg-sunken px-4 py-3 text-small text-ink-2">{t('draftNotice')}</p>
          <p className="mt-6 text-body text-ink-2">{t(kind === 'privacy' ? 'privacyIntro' : 'termsIntro')}</p>
          <nav aria-labelledby="toc-h" className="mt-8">
            <h2 id="toc-h" className="text-small font-medium text-ink-3">{t('contents')}</h2>
            <ol className="mt-2 list-decimal ps-5 text-body">
              {sections.map((s) => <li key={s}><a href={`#${s}`} className="inline-flex min-h-11 items-center underline sm:min-h-0">{t(`${kind}.${s}.title`)}</a></li>)}
            </ol>
          </nav>
          {sections.map((s, i) => (
            <section key={s} id={s} aria-labelledby={`${s}-h`} className="mt-10 scroll-mt-20">
              <h2 id={`${s}-h`} className="text-h3">{i + 1}. {t(`${kind}.${s}.title`)}</h2>
              {t(`${kind}.${s}.body`).split('\n\n').map((para, j) => <p key={j} className="mt-3 text-body text-ink-2">{para}</p>)}
            </section>
          ))}
        </Container>
      </main>
      <SiteFooter locale={locale} market={market} markets={markets} />
    </>
  );
}
