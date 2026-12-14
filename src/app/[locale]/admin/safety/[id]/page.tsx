import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { getErrandForParticipant } from '@/modules/errands/service';
import { mapLink } from '@/modules/safety/domain/safety';
import { acknowledgeAlert, alertContacts, alertPoint, getAlert, handoverVerified, locationTrail, resolveAlert, SafetyError } from '@/modules/safety/service';
import { defaultDb, getMarketById, requireAdminAnyOf } from '@/server/context';
import { dialable, onAlertHandled } from '@/server/safety';
import { Notice, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminSafety.title') };
}

const PERMS = ['ops', 'support'] as const;

async function acknowledge(locale: string, alertId: string) {
  'use server';
  const { account, scope } = await requireAdminAnyOf([...PERMS]);
  let q = 'done=ack';
  try {
    await onAlertHandled('acknowledged', await acknowledgeAlert(defaultDb(), { adminId: account.id, adminScope: scope, alertId }));
  } catch (e) {
    if (!(e instanceof SafetyError)) throw e;
    q = `error=${encodeURIComponent(e.code)}`;
  }
  redirect(`/${locale}/admin/safety/${alertId}?${q}`);
}

async function resolve(locale: string, alertId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdminAnyOf([...PERMS]);
  let q = 'done=resolved';
  try {
    await onAlertHandled('resolved', await resolveAlert(defaultDb(), { adminId: account.id, adminScope: scope, alertId, note: String(form.get('note') ?? '') }));
  } catch (e) {
    if (!(e instanceof SafetyError)) throw e;
    q = `error=${encodeURIComponent(e.code)}`;
  }
  redirect(`/${locale}/admin/safety/${alertId}?${q}`);
}

/** One alert: who to call, where they were, what happened on the errand, and handling it. */
export default async function SafetyAlertDetail({ params, searchParams }: { params: Promise<{ locale: string; id: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const { session } = await requireAdminAnyOf([...PERMS]);
  const db = defaultDb();
  const a = await getAlert(db, session.claims, id); // RLS: admin's markets only
  if (!a) notFound();
  const data = await getErrandForParticipant(db, session.claims, a.errandId);
  if (!data) notFound();
  const { errand: e, events } = data;
  const m = (await getMarketById(e.marketId))!;
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const when = (x: Date) => format.dateTime(x, { dateStyle: 'medium', timeStyle: 'short', timeZone: m.timezone });
  const [people, trail, handover] = await Promise.all([alertContacts(db, e), locationTrail(db, session.claims, e.id, 20), handoverVerified(db, e.id)]);
  const point = alertPoint(a);
  const row = 'border-t border-line py-3';
  const phone = (label: string, name: string | null | undefined, e164: string | null | undefined, testId: string) => {
    const d = dialable(e164 ?? null, m.phoneRegions);
    return (
      <div className={row} data-testid={testId}>
        <dt className="text-ink-3">{label}</dt>
        <dd className="mt-1 text-body">{name || '—'}{d ? <> · <a href={`tel:${d.e164}`} dir="ltr" className="font-medium underline">{d.label}</a></> : ` · ${t('adminSafety.noPhone')}`}</dd>
      </div>
    );
  };
  return (
    <Container className="max-w-[48rem] py-10">
      <Link href={`/${locale}/admin/safety`} className="inline-flex min-h-11 items-center text-small underline">{t('adminSafety.back')}</Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <h1 className="min-w-0 text-h1 text-balance">{t(`adminSafety.kinds.${a.kind}`)}</h1>
        <Badge tone={a.status === 'open' ? 'accent' : 'neutral'} data-testid="alert-status" data-status={a.status}>{t(`adminSafety.statuses.${a.status}`)}</Badge>
      </div>
      <p className="mt-1 text-body text-ink-2">{e.title} · {t(`errandStatus.${e.status}`)}</p>
      <div className="mt-4 flex flex-col gap-3">
        {sp.done ? <Notice tone="success">{t(sp.done === 'ack' ? 'adminSafety.acknowledgedDone' : 'adminSafety.resolvedDone')}</Notice> : null}
        {sp.error ? <Notice tone="danger">{t.has(`adminSafety.errors.${sp.error}`) ? t(`adminSafety.errors.${sp.error}` as never) : t('common.error')}</Notice> : null}
        {a.status !== 'resolved' ? <Notice>{t('adminSafety.guidance', { numbers: m.emergencyNumbers.join(' · ') })}</Notice> : null}
      </div>

      <dl className="mt-6 border-b border-line text-small">
        <div className={row}>
          <dt className="text-ink-3">{t('adminSafety.raised')}</dt>
          <dd className="mt-1 text-body">
            {a.raisedRole ? t('adminSafety.raisedByRole', { role: t(`adminSafety.roles.${a.raisedRole}`) }) : t('adminSafety.system')} · <span className="tabular-nums">{when(a.createdAt)}</span>
          </dd>
          {a.note ? <dd className="mt-1 whitespace-pre-line text-body">“{a.note}”</dd> : null}
        </div>
        <div className={row}>
          <dt className="text-ink-3">{t('adminSafety.where')}</dt>
          <dd className="mt-1 text-body">{point ? <a href={mapLink(point)} target="_blank" rel="noopener noreferrer" className="underline" data-testid="alert-map">{t('adminSafety.openMap')}</a> : t('adminSafety.noPlace')}</dd>
        </div>
        {phone(t('adminSafety.customer'), people.customer?.name, people.customer?.phone, 'contact-customer')}
        {phone(t('adminSafety.runner'), people.runner?.name, people.runner?.phone, 'contact-runner')}
        {e.runnerId ? (
          <div className={row} data-testid="contact-emergency">
            <dt className="text-ink-3">{t('adminSafety.emergencyContact')}</dt>
            <dd className="mt-1 text-body">
              {people.emergencyContact ? (() => {
                const d = dialable(people.emergencyContact.phone, m.phoneRegions)!;
                return <>{people.emergencyContact.name || '—'} · <a href={`tel:${d.e164}`} dir="ltr" className="font-medium underline">{d.label}</a></>;
              })() : t('adminSafety.noEmergencyContact')}
            </dd>
            {a.contactNotifiedAt ? <dd className="mt-1 text-ink-3">{t('adminSafety.contactNotified', { when: when(a.contactNotifiedAt) })}</dd> : null}
          </div>
        ) : null}
        {handover ? (
          <div className={row}><dt className="text-ink-3">{t('adminSafety.handover')}</dt>
            <dd className="mt-1 text-body">{handover.verified && handover.verifiedAt ? t('adminSafety.handoverVerified', { when: when(handover.verifiedAt) }) : t('adminSafety.handoverNotVerified', { attempts: handover.attempts })}</dd>
          </div>
        ) : null}
      </dl>

      {a.status === 'resolved' && a.resolvedAt ? (
        <p className="mt-6 text-body" data-testid="alert-resolution">{t('adminSafety.resolvedAt', { when: when(a.resolvedAt) })}{a.resolutionNote ? ` · ${a.resolutionNote}` : ''}</p>
      ) : (
        <div className="mt-8 flex flex-col gap-6">
          {a.status === 'open' ? (
            <form action={acknowledge.bind(null, locale, a.id)} className="flex flex-col gap-2">
              <p className="text-small text-ink-3">{a.raisedBy ? t('adminSafety.acknowledgeHelp') : t('adminSafety.acknowledgeHelpSystem')}</p>
              <SubmitButton className="self-start" data-testid="alert-ack">{t('adminSafety.acknowledge')}</SubmitButton>
            </form>
          ) : a.acknowledgedAt ? <p className="text-small text-ink-3">{t('adminSafety.acknowledgedAt', { when: when(a.acknowledgedAt) })}</p> : null}
          <form action={resolve.bind(null, locale, a.id)} className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-small font-medium">{t('adminSafety.note')}<Textarea name="note" required maxLength={1000} rows={3} /></label>
            <SubmitButton variant="secondary" className="self-start" data-testid="alert-resolve">{t('adminSafety.resolve')}</SubmitButton>
          </form>
        </div>
      )}

      <section className="mt-10" aria-labelledby="trail-h">
        <h2 id="trail-h" className="text-h3">{t('adminSafety.trail')}</h2>
        {trail.length === 0 ? <p className="mt-2 text-small text-ink-3">{t('adminSafety.noTrail')}</p> : (
          <ol className="mt-2 border-b border-line" data-testid="location-trail">
            {trail.map((p) => (
              <li key={p.id} className="flex justify-between gap-4 border-t border-line py-2 text-small">
                <a href={mapLink(p)} target="_blank" rel="noopener noreferrer" className="underline tabular-nums" dir="ltr">{p.lat.toFixed(5)}, {p.lng.toFixed(5)}</a>
                <span className="tabular-nums text-ink-3">{when(p.recordedAt)}{p.accuracyM !== null ? ` · ±${p.accuracyM} m` : ''}</span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="mt-10" aria-labelledby="tl-h">
        <h2 id="tl-h" className="text-h3">{t('errands.timeline')}</h2>
        <ol className="mt-2 border-b border-line">
          {events.map((ev) => (
            <li key={ev.id} className="flex justify-between gap-4 border-t border-line py-2 text-small">
              <span>{t.has(`errands.events.${ev.event}`) ? t(`errands.events.${ev.event}` as never) : ev.event}</span>
              <span className="tabular-nums text-ink-3">{when(ev.at)}</span>
            </li>
          ))}
        </ol>
      </section>
    </Container>
  );
}
