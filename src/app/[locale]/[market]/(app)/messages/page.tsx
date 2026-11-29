import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { listConversations, participantNames } from '@/modules/messaging/service';
import { defaultDb, requireAccount } from '@/server/context';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('chat.inbox') };
}

export default async function Inbox({ params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/messages`);
  const t = await getTranslations();
  const format = await getFormatter();
  const rows = await listConversations(defaultDb(), session.claims);
  const names = await participantNames(defaultDb(), rows.flatMap((r) => [r.customerId, r.runnerId]));
  const now = new Date();
  const sameDay = (d: Date) => format.dateTime(d, { dateStyle: 'short', timeZone: market.timezone }) === format.dateTime(now, { dateStyle: 'short', timeZone: market.timezone });
  const when = (d: Date) => sameDay(d)
    ? format.dateTime(d, { timeStyle: 'short', timeZone: market.timezone })
    : format.dateTime(d, { day: 'numeric', month: 'short', timeZone: market.timezone });
  const unreadTotal = rows.filter((r) => r.unread).length;
  return (
    <Container className="max-w-[44rem] py-12">
      <h1 className="text-h1">{t('chat.inbox')}</h1>
      {unreadTotal ? <p className="mt-1 text-small text-ink-2">{t('chat.unreadSummary', { count: unreadTotal })}</p> : null}
      <p className="mt-2 text-small text-ink-3">{t('support.inboxPrompt')} <Link href={`/${locale}/${slug}/support`} className="underline">{t('support.inboxLink')}</Link></p>
      {rows.length === 0 ? (
        <div className="mt-8 flex flex-col gap-2">
          <p className="text-body text-ink-2">{t('chat.empty')}</p>
          <p className="text-small text-ink-3">{t('chat.emptyHint')}</p>
        </div>
      ) : (
        <ul className="mt-8 border-b border-line" data-testid="inbox">
          {rows.map((r) => {
            const iAmCustomer = r.customerId === account.id;
            const other = iAmCustomer ? r.runnerId : r.customerId;
            const preview = r.last
              ? `${r.last.senderId === account.id ? `${t('chat.you')}: ` : ''}${r.last.body || (r.last.media === 'audio' ? t('chat.voiceNote') : r.last.media ? t('chat.photo') : '')}`
              : t('chat.noMessages');
            return (
              <li key={r.id} className="border-t border-line">
                <Link href={`/${locale}/${slug}/messages/${r.id}`} className="flex min-h-16 items-center justify-between gap-4 py-3 hover:bg-sunken">
                  <span className="flex min-w-0 items-start gap-3">
                    <span aria-hidden className={`mt-2 size-2 shrink-0 rounded-full ${r.unread ? 'bg-accent' : 'bg-transparent'}`} />
                    <span className="min-w-0">
                      <span className="flex items-baseline gap-2">
                        <span className={`truncate ${r.unread ? 'font-semibold' : 'font-medium'}`}>{names.get(other)}</span>
                        <span className="shrink-0 text-micro text-ink-3">{iAmCustomer ? t('chat.roleRunner') : t('chat.roleCustomer')}</span>
                      </span>
                      <span className="block truncate text-small text-ink-3">{t('chat.about', { title: r.errandTitle })}</span>
                      <span className={`block truncate text-small ${r.unread ? 'text-ink' : 'text-ink-2'}`} data-testid="preview">{preview}</span>
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    {r.lastMessageAt ? <span className="text-micro text-ink-3">{when(r.lastMessageAt)}</span> : null}
                    {r.unread ? <Badge tone="accent">{t('chat.new')}</Badge> : r.status !== 'open' ? <span className="text-micro text-ink-3">{t('chat.closed')}</span> : null}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Container>
  );
}
