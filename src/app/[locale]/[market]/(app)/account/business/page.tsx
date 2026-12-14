import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { NAME_MAX, NAME_MIN } from '@/modules/business/domain/business';
import { listMyBusinesses, listMyInvites } from '@/modules/business/service';
import { defaultDb, requireAccount } from '@/server/context';
import { Field, Input, Notice } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { createBusinessAction, respondInviteAction } from './actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('business.listTitle') };
}

/** Business accounts (docs/architecture/18): the teams you're on, invitations to you, and starting one. */
export default async function Businesses({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ ok?: string; err?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { session } = await requireAccount(locale, slug, `/${locale}/${slug}/account/business`);
  const t = await getTranslations();
  const format = await getFormatter();
  const db = defaultDb();
  const [mine, invites] = await Promise.all([listMyBusinesses(db, session.claims), listMyInvites(db, session.claims)]);
  const sp = await searchParams;
  const base = `/${locale}/${slug}`;
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`${base}/account`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('business.listTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('business.listLead')}</p>
      {sp.ok && t.has(`business.ok.${sp.ok}`) ? <div className="mt-4"><Notice tone="success">{t(`business.ok.${sp.ok}` as never)}</Notice></div> : null}
      {sp.err ? <div className="mt-4"><Notice tone="danger">{t.has(`business.errors.${sp.err}`) ? t(`business.errors.${sp.err}` as never) : t('common.error')}</Notice></div> : null}

      {invites.length ? (
        <section aria-labelledby="invites-h" className="mt-10">
          <h2 id="invites-h" className="text-h3">{t('business.invitesTitle')}</h2>
          <ul className="mt-4 border-b border-line" data-testid="business-invites">
            {invites.map((i) => (
              <li key={i.id} className="flex flex-col gap-3 border-t border-line py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="font-medium text-ink">{i.businessName}</p>
                  <p className="text-small text-ink-3">
                    {t('business.invitedAs', { name: i.invitedBy, role: t(`business.roles.${i.role}`) })}
                    {' · '}
                    {t('business.inviteExpires', { date: format.dateTime(i.expiresAt, { dateStyle: 'medium' }) })}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <form action={respondInviteAction.bind(null, locale, slug, i.id, true)}><Button type="submit">{t('business.accept')}</Button></form>
                  <form action={respondInviteAction.bind(null, locale, slug, i.id, false)}><Button type="submit" variant="ghost">{t('business.decline')}</Button></form>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="mine-h" className="mt-10">
        <h2 id="mine-h" className="text-h3">{t('business.yourTeams')}</h2>
        {mine.length === 0 ? <p className="mt-3 text-body text-ink-2">{t('business.none')}</p> : (
          <ul className="mt-4 border-b border-line" data-testid="my-businesses">
            {mine.map((b) => (
              <li key={b.id} className="border-t border-line">
                <Link href={`${base}/account/business/${b.id}`} className="flex min-h-11 flex-wrap items-center justify-between gap-3 py-4 hover:bg-sunken">
                  <span className="min-w-0">
                    <span className="block font-medium text-ink">{b.name}</span>
                    <span className="block text-small text-ink-3">{t('business.memberCount', { count: b.members })}</span>
                  </span>
                  <span className="flex gap-2">
                    {b.status === 'closed' ? <Badge tone="outline">{t('business.closedBadge')}</Badge> : null}
                    <Badge tone={b.role === 'admin' ? 'accent' : 'neutral'}>{t(`business.roles.${b.role}`)}</Badge>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="new-h" className="mt-12 rounded-lg border border-line bg-surface p-6">
        <h2 id="new-h" className="text-h3">{t('business.createTitle')}</h2>
        <p className="mt-2 text-body text-ink-2">{t('business.createBody')}</p>
        <form action={createBusinessAction.bind(null, locale, slug)} className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-end">
          <Field id="business-name" label={t('business.name')} className="grow">
            <Input id="business-name" name="name" required minLength={NAME_MIN} maxLength={NAME_MAX} autoComplete="organization" />
          </Field>
          <Button type="submit" variant="ink">{t('business.create')}</Button>
        </form>
      </section>
    </Container>
  );
}
