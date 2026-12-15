import { localized } from '@/lib/localized-text';
import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { participantNames } from '@/modules/messaging/service';
import { accountHistory, getReport } from '@/modules/messaging/reports';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { formatDuration } from '@/ui/chat/format';
import { Field, Notice, Textarea } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { accountStatusAction, assignReportAction, reopenReportAction, resolveReportAction } from '../actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminReports.title') };
}

export default async function ReportDetail({ params, searchParams }: { params: Promise<{ locale: string; id: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { session, account, scope } = await requireAdmin('support');
  const db = defaultDb();
  const d = await getReport(db, session.claims, id); // RLS: support staff of the report's market
  if (!d) notFound();
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const { report: r, subject, conversation: conv, transcript, history } = d;
  const market = await getMarketById(r.marketId);
  const tz = market?.timezone;
  const names = await participantNames(db, [...new Set([r.subjectId, ...(r.reporterId ? [r.reporterId] : []), ...(r.assignedTo ? [r.assignedTo] : []), ...(r.resolvedBy ? [r.resolvedBy] : []), ...transcript.map((m) => m.senderId)])]);
  const decisions = subject ? await accountHistory(db, scope, subject.id) : [];
  const deciders = await participantNames(db, [...new Set(decisions.map((x) => x.actorId))]);
  const when = (x: Date) => format.dateTime(x, { dateStyle: 'medium', timeStyle: 'short', timeZone: tz });
  const auto = r.source === 'system' && r.details ? (JSON.parse(r.details) as { attempts?: number; kinds?: string[] }) : null;
  const dt = 'text-micro uppercase tracking-wide text-ink-3';
  const role = (uid: string) => (conv ? (uid === conv.customerId ? t('chat.roleCustomer') : uid === conv.runnerId ? t('chat.roleRunner') : '') : '');
  return (
    <Container className="max-w-[48rem] py-8">
      <Link href={`/${locale}/admin/reports`} className="inline-flex min-h-11 items-center text-small underline">{t('adminReports.title')}</Link>
      <h1 className="mt-2 flex flex-wrap items-center gap-3 text-h2">
        {t(`chat.reasons.${r.reasonCode}` as never)}
        <Badge tone={r.status === 'open' ? 'accent' : 'neutral'}>{t(`adminReports.statuses.${r.status}`)}</Badge>
      </h1>
      <p className="text-small text-ink-2">
        {r.source === 'system' ? t('adminReports.automatic') : t('adminReports.reportedBy', { name: names.get(r.reporterId!) ?? '—' })} · {when(r.createdAt)} · {market ? localized(market.name, locale) : ''}
      </p>
      {sp.done ? <div className="mt-4"><Notice tone="success">{t(`adminReports.done.${sp.done}` as never)}</Notice></div> : null}
      {sp.error ? <div className="mt-4"><Notice tone="danger">{t(`adminReports.errors.${sp.error}` as never)}</Notice></div> : null}

      <section className="mt-6 rounded-lg border border-line bg-surface p-4" aria-labelledby="what-h">
        <h2 id="what-h" className="text-h3">{t('adminReports.what')}</h2>
        {auto ? (
          <p className="mt-2 text-body">{t('adminReports.autoContact', { count: auto.attempts ?? 0, kinds: (auto.kinds ?? []).map((k) => t(`chat.contactKinds.${k}` as never)).join(', ') })}</p>
        ) : r.details ? <p className="mt-2 whitespace-pre-line text-body" data-testid="report-details">{r.details}</p> : <p className="mt-2 text-small text-ink-3">{t('adminReports.noDetails')}</p>}
        {r.status !== 'open' ? (
          <p className="mt-3 text-small text-ink-2" data-testid="resolution">
            {t('adminReports.resolvedBy', { outcome: t(`adminReports.statuses.${r.status}`), name: names.get(r.resolvedBy!) ?? '—', when: when(r.resolvedAt!) })}: {r.resolutionNote}
          </p>
        ) : null}
      </section>

      {subject ? (
        <section className="mt-6" aria-labelledby="who-h">
          <h2 id="who-h" className="text-h3">{t('adminReports.person')}</h2>
          <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-small sm:grid-cols-3" data-testid="subject">
            <div><dt className={dt}>{t('adminReports.name')}</dt><dd>{subject.name ?? '—'}</dd></div>
            <div><dt className={dt}>{t('adminSupport.phone')}</dt><dd className="tabular-nums">{subject.phone ?? '—'}</dd></div>
            <div><dt className={dt}>{t('adminSupport.role')}</dt><dd>{subject.runnerKyc ? t('adminSupport.runnerKyc', { status: subject.runnerKyc }) : t('chat.roleCustomer')}</dd></div>
            <div><dt className={dt}>{t('adminReports.account')}</dt><dd><Badge tone={subject.status === 'active' ? 'neutral' : 'accent'}>{t(`adminReports.accountStatuses.${subject.status}` as never)}</Badge></dd></div>
            <div><dt className={dt}>{t('adminReports.joined')}</dt><dd>{format.dateTime(subject.createdAt, { dateStyle: 'medium', timeZone: tz })}</dd></div>
            <div><dt className={dt}>{t('adminReports.otherReports')}</dt><dd>{history.length}</dd></div>
          </dl>
          {subject.status === 'active' || subject.status === 'suspended' ? (
            <form action={accountStatusAction.bind(null, locale, id, subject.id, subject.status === 'active' ? 'suspended' : 'active')} className="mt-4 flex flex-col gap-3 rounded-lg border border-line p-4">
              <p className="text-small text-ink-2">{subject.status === 'active' ? t('adminReports.suspendHint') : t('adminReports.reinstateHint')}</p>
              <Field id="status-note" label={t('adminReports.reasonNote')}><Textarea id="status-note" name="note" required maxLength={1000} className="min-h-16" /></Field>
              <Button type="submit" variant={subject.status === 'active' ? 'ink' : 'secondary'} className="self-start">
                {subject.status === 'active' ? t('adminReports.suspend') : t('adminReports.reinstate')}
              </Button>
            </form>
          ) : null}
          {decisions.length ? (
            <ul className="mt-3 text-small text-ink-2" data-testid="account-history">
              {decisions.map((x) => <li key={x.id}>{when(x.createdAt)} · {t(`adminReports.audit.${x.action}` as never)} · {deciders.get(x.actorId)}: {(x.data as { note?: string }).note}</li>)}
            </ul>
          ) : null}
        </section>
      ) : null}

      <section className="mt-8" aria-labelledby="act-h">
        <h2 id="act-h" className="text-h3">{t('adminReports.decision')}</h2>
        <p className="mt-1 text-small text-ink-3">
          {t('adminSupport.assigned')}: {r.assignedTo ? (r.assignedTo === account.id ? t('adminSupport.you') : names.get(r.assignedTo)) : t('adminSupport.unassigned')}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <form action={assignReportAction.bind(null, locale, id, r.assignedTo !== account.id)}>
            <Button type="submit" variant="ghost">{r.assignedTo !== account.id ? t('adminSupport.assignMe') : t('adminSupport.unassign')}</Button>
          </form>
          {r.status !== 'open' ? <form action={reopenReportAction.bind(null, locale, id)}><Button type="submit" variant="secondary">{t('adminSupport.reopen')}</Button></form> : null}
        </div>
        {r.status === 'open' ? (
          <form action={resolveReportAction.bind(null, locale, id)} className="mt-4 flex flex-col gap-3">
            <Field id="resolve-note" label={t('adminReports.resolveNote')} hint={t('adminReports.resolveHint')}><Textarea id="resolve-note" name="note" required maxLength={1000} className="min-h-16" /></Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" name="outcome" value="actioned">{t('adminReports.markActioned')}</Button>
              <Button type="submit" name="outcome" value="dismissed" variant="secondary">{t('adminReports.dismiss')}</Button>
            </div>
          </form>
        ) : null}
      </section>

      {conv ? (
        <section className="mt-10" aria-labelledby="chat-h">
          <h2 id="chat-h" className="text-h3">{t('adminReports.chat')}</h2>
          <p className="mt-1 text-small text-ink-2">{t('chat.about', { title: conv.errandTitle })} · {t(`errandStatus.${conv.errandStatus}` as never)}</p>
          {transcript.length === 0 ? <p className="mt-3 text-small text-ink-3">{t('chat.noMessages')}</p> : (
            <ol className="mt-4 flex flex-col gap-3" data-testid="transcript">
              {transcript.map((m) => {
                const flagged = m.senderId === r.subjectId;
                return (
                  <li key={m.id} className={`rounded-md border px-3 py-2 ${flagged ? 'border-danger/40 bg-surface' : 'border-line bg-sunken'}`}>
                    <p className="text-micro text-ink-3">{names.get(m.senderId)} ({role(m.senderId)}) · {when(m.createdAt)}</p>
                    {m.body ? <p className="mt-1 whitespace-pre-line break-words text-body">{m.body}</p> : null}
                    {m.mediaId && m.mediaKind === 'message_audio' ? (
                      <span className="mt-1 flex items-center gap-2">
                        <audio controls preload="none" src={`/api/media/${m.mediaId}`} className="h-10 w-56 max-w-full" aria-label={t('chat.voiceNote')} />
                        <span className="text-micro tabular-nums text-ink-3">{formatDuration(m.durationMs ?? 0)}</span>
                      </span>
                    ) : m.mediaId ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <a href={`/api/media/${m.mediaId}`} target="_blank" rel="noopener"><img src={`/api/media/${m.mediaId}`} alt={t('chat.photo')} loading="lazy" className="mt-1 max-h-48 rounded-md" /></a>
                    ) : m.mediaRemoved ? (
                      <p className="mt-1 text-small italic text-ink-3">{t(m.mediaKind === 'message_audio' ? 'chat.voiceNoteRemoved' : 'chat.photoRemoved')}</p>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      ) : null}

      {history.length ? (
        <section className="mt-10" aria-labelledby="hist-h">
          <h2 id="hist-h" className="text-h3">{t('adminReports.history')}</h2>
          <ul className="mt-3 border-t border-line" data-testid="history">
            {history.map((h) => (
              <li key={h.id} className="border-b border-line">
                <Link href={`/${locale}/admin/reports/${h.id}`} className="flex min-h-11 items-center justify-between gap-3 py-2 text-small hover:bg-sunken">
                  <span>{t(`chat.reasons.${h.reasonCode}` as never)} · {when(h.createdAt)}</span>
                  <Badge tone={h.status === 'open' ? 'accent' : 'neutral'}>{t(`adminReports.statuses.${h.status}`)}</Badge>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Container>
  );
}
