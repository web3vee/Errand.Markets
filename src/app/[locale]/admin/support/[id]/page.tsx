import { localized } from '@/lib/localized-text';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { errands, runnerProfiles, users } from '../../../../../../db/schema';
import { participantNames } from '@/modules/messaging/service';
import { getSupportThread } from '@/modules/messaging/support';
import { markReadByKey } from '@/modules/notifications/service';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { Thread } from '@/ui/chat/thread';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { staffReplyAction, supportAssignAction, supportStatusAction } from '../actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminSupport.title') };
}

export default async function StaffThread({ params }: { params: Promise<{ locale: string; id: string }> }) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { session, account } = await requireAdmin('support');
  const db = defaultDb();
  const th = await getSupportThread(db, session.claims, id, 'staff'); // RLS: support staff of this market
  if (!th || th.thread.userId === account.id) notFound();
  await markReadByKey(db, session.claims, `support-staff:${id}`);
  const t = await getTranslations();
  const c = th.thread;
  const market = await getMarketById(c.marketId);
  const names = await participantNames(db, [...new Set([c.userId, ...(c.assignedTo ? [c.assignedTo] : []), ...th.messages.map((m) => m.senderId)])]);
  // Context for the agent: who they are and what the errand is (admin read; scope already enforced above).
  const [u] = await db.select({ phone: users.phoneE164, status: users.status }).from(users).where(eq(users.id, c.userId));
  const [rp] = await db.select({ kyc: runnerProfiles.kycStatus }).from(runnerProfiles).where(eq(runnerProfiles.userId, c.userId));
  const [e] = c.errandId ? await db.select({ title: errands.title, status: errands.status }).from(errands).where(eq(errands.id, c.errandId)) : [];
  const dt = 'text-micro uppercase tracking-wide text-ink-3';
  return (
    <Container className="max-w-[44rem] py-8">
      <Link href={`/${locale}/admin/support`} className="inline-flex min-h-11 items-center text-small underline">{t('adminSupport.title')}</Link>
      <h1 className="mt-2 flex flex-wrap items-center gap-3 text-h2">
        {names.get(c.userId)}
        <Badge tone={c.status === 'open' ? 'accent' : 'neutral'}>{t(`adminSupport.statuses.${c.status}`)}</Badge>
      </h1>
      <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-small sm:grid-cols-3" data-testid="support-context">
        <div><dt className={dt}>{t('adminSupport.topic')}</dt><dd>{t(`support.topics.${c.topic}`)}</dd></div>
        <div><dt className={dt}>{t('adminSupport.market')}</dt><dd>{market ? localized(market.name, locale) : ''}</dd></div>
        <div><dt className={dt}>{t('adminSupport.phone')}</dt><dd className="tabular-nums">{u?.phone ?? '—'}</dd></div>
        <div><dt className={dt}>{t('adminSupport.role')}</dt><dd>{rp ? t('adminSupport.runnerKyc', { status: rp.kyc }) : t('chat.roleCustomer')}</dd></div>
        {e ? <div className="col-span-2"><dt className={dt}>{t('adminSupport.errand')}</dt><dd>{e.title} · {t(`errandStatus.${e.status}` as never)}</dd></div> : null}
        <div><dt className={dt}>{t('adminSupport.assigned')}</dt><dd>{c.assignedTo ? (c.assignedTo === account.id ? t('adminSupport.you') : names.get(c.assignedTo)) : t('adminSupport.unassigned')}</dd></div>
      </dl>
      <div className="mt-4 flex flex-wrap gap-2">
        {c.assignedTo !== account.id ? (
          <form action={supportAssignAction.bind(null, locale, id, true)}><Button type="submit" variant="secondary">{t('adminSupport.assignMe')}</Button></form>
        ) : (
          <form action={supportAssignAction.bind(null, locale, id, false)}><Button type="submit" variant="ghost">{t('adminSupport.unassign')}</Button></form>
        )}
        <form action={supportStatusAction.bind(null, locale, id, c.status === 'open' ? 'resolved' : 'open')}>
          <Button type="submit" variant="secondary">{c.status === 'open' ? t('adminSupport.resolve') : t('adminSupport.reopen')}</Button>
        </form>
      </div>
      <Thread
        pollUrl={`/api/support/${id}/messages?side=staff`} me={account.id} perspective="staff" otherName={names.get(c.userId) ?? ''}
        initial={th.messages.map((m) => ({ id: m.id, senderId: m.senderId, body: m.body, mediaId: m.mediaId, mediaKind: m.mediaKind, mediaRemoved: m.mediaRemoved, durationMs: m.durationMs, fromStaff: m.fromStaff, createdAt: m.createdAt.toISOString() }))}
        initialHasOlder={th.hasOlder} initialOtherReadAt={th.otherReadAt?.toISOString() ?? null} initialOtherTyping={th.otherTyping}
        readOnly={false} action={staffReplyAction.bind(null, locale, id)} names={Object.fromEntries(names)} locale={locale} timeZone={market?.timezone ?? 'UTC'}
      />
    </Container>
  );
}
