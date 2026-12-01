import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { errandsForSupport, listMySupportThreads, SUPPORT_TOPICS } from '@/modules/messaging/support';
import { defaultDb, requireAccount } from '@/server/context';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { openSupportAction } from './actions';
import { NewSupportForm } from './new-form';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('support.title') };
}

export default async function Support({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ errand?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/support`);
  const t = await getTranslations();
  const format = await getFormatter();
  const db = defaultDb();
  const [threads, errands] = await Promise.all([listMySupportThreads(db, session.claims), errandsForSupport(db, session.claims)]);
  const want = (await searchParams).errand;
  const defaultErrandId = want && errands.some((e) => e.id === want) ? want : null;
  const title = (id: string | null) => errands.find((e) => e.id === id)?.title;
  return (
    <Container className="max-w-[44rem] py-12">
      <h1 className="text-h1">{t('support.title')}</h1>
      <p className="mt-2 text-body text-ink-2">{t('support.intro')}</p>

      {threads.length ? (
        <section className="mt-8" aria-labelledby="mine-h">
          <h2 id="mine-h" className="text-h3">{t('support.yourConversations')}</h2>
          <ul className="mt-3 border-b border-line" data-testid="support-threads">
            {threads.map((r) => {
              const preview = r.last ? `${r.last.fromStaff ? `${t('support.team')}: ` : `${t('chat.you')}: `}${r.last.body || (r.last.media === 'audio' ? t('chat.voiceNote') : t('chat.photo'))}` : '';
              return (
                <li key={r.id} className="border-t border-line">
                  <Link href={`/${locale}/${slug}/support/${r.id}`} className="flex min-h-16 items-center justify-between gap-4 py-3 hover:bg-sunken">
                    <span className="flex min-w-0 items-start gap-3">
                      <span aria-hidden className={`mt-2 size-2 shrink-0 rounded-full ${r.unread ? 'bg-accent' : 'bg-transparent'}`} />
                      <span className="min-w-0">
                        <span className={`block truncate ${r.unread ? 'font-semibold' : 'font-medium'}`}>{t(`support.topics.${r.topic}`)}{title(r.errandId) ? ` · ${title(r.errandId)}` : ''}</span>
                        <span className="block truncate text-small text-ink-2">{preview}</span>
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-1">
                      {r.lastMessageAt ? <span className="text-micro text-ink-3">{format.dateTime(r.lastMessageAt, { day: 'numeric', month: 'short', timeZone: market.timezone })}</span> : null}
                      {r.unread ? <Badge tone="accent">{t('chat.new')}</Badge> : <span className="text-micro text-ink-3">{t(`support.statuses.${r.status}`)}</span>}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section className="mt-10" aria-labelledby="new-h">
        <h2 id="new-h" className="text-h3">{t('support.newTitle')}</h2>
        <p className="mt-1 text-small text-ink-3">{t('support.newHint')}</p>
        <NewSupportForm action={openSupportAction.bind(null, locale, slug)} topics={SUPPORT_TOPICS} errands={errands.map(({ id, title }) => ({ id, title }))} defaultErrandId={defaultErrandId} />
      </section>
    </Container>
  );
}
