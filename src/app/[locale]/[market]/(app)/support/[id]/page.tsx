import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { errands } from '../../../../../../../db/schema';
import { participantNames } from '@/modules/messaging/service';
import { getSupportThread } from '@/modules/messaging/support';
import { markReadByKey } from '@/modules/notifications/service';
import { defaultDb, requireAccount } from '@/server/context';
import { Thread } from '@/ui/chat/thread';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { sendSupportAction } from '../actions';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('support.title') };
}

export default async function SupportThreadPage({ params }: { params: Promise<{ locale: string; market: string; id: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { account, session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/support/${id}`);
  const db = defaultDb();
  const th = await getSupportThread(db, session.claims, id, 'user'); // RLS: the thread's user (or support staff)
  if (!th || th.thread.userId !== account.id) notFound();
  await markReadByKey(db, session.claims, `support:${id}`);
  const t = await getTranslations();
  const names = await participantNames(db, [...new Set(th.messages.map((m) => m.senderId))]);
  const [e] = th.thread.errandId ? await db.select({ title: errands.title }).from(errands).where(eq(errands.id, th.thread.errandId)) : [];
  return (
    <Container className="max-w-[40rem] py-8">
      <Link href={`/${locale}/${slug}/support`} className="inline-flex min-h-11 items-center text-small underline">{t('support.title')}</Link>
      <h1 className="mt-2 flex flex-wrap items-center gap-3 text-h2">
        {t('support.team')}
        <Badge tone={th.thread.status === 'open' ? 'accent' : 'neutral'}>{t(`support.statuses.${th.thread.status}`)}</Badge>
      </h1>
      <p className="text-small text-ink-2">
        {t(`support.topics.${th.thread.topic}`)}
        {e ? <> · <Link href={`/${locale}/${slug}/errands/${th.thread.errandId}`} className="underline">{e.title}</Link></> : null}
      </p>
      {th.thread.status === 'resolved' ? <p className="mt-3 text-small text-ink-3">{t('support.resolvedHint')}</p> : null}
      <Thread
        pollUrl={`/api/support/${id}/messages`} me={account.id} perspective="user" otherName={t('support.team')}
        initial={th.messages.map((m) => ({ id: m.id, senderId: m.senderId, body: m.body, mediaId: m.mediaId, mediaKind: m.mediaKind, mediaRemoved: m.mediaRemoved, durationMs: m.durationMs, fromStaff: m.fromStaff, createdAt: m.createdAt.toISOString() }))}
        initialHasOlder={th.hasOlder} initialOtherReadAt={th.otherReadAt?.toISOString() ?? null} initialOtherTyping={th.otherTyping}
        readOnly={false} action={sendSupportAction.bind(null, locale, slug, id)} names={Object.fromEntries(names)} locale={locale} timeZone={market.timezone}
        emptyHint={t('support.waiting')}
      />
    </Container>
  );
}
