import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { maskPhone } from '@/lib/phone';
import { minorToInput } from '@/modules/errands/domain/amount';
import { BUSINESS_ROLES, budgetLeft, budgetUsed, canManage, canPost, NAME_MAX, NAME_MIN } from '@/modules/business/domain/business';
import { getBusiness, teamErrands } from '@/modules/business/service';
import { billingFor, listInvoices } from '@/modules/business/invoicing';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Checkbox, Field, Input, Notice, Select } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { changeRoleAction, closeBusinessAction, inviteAction, removeMemberAction, revokeInviteAction, saveSettingsAction } from '../actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('business.listTitle') };
}

/** One business account (docs/architecture/18): this month, the team's errands, the team, and (admins) settings. */
export default async function BusinessPage({ params, searchParams }: { params: Promise<{ locale: string; market: string; id: string }>; searchParams: Promise<{ ok?: string; err?: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  const base = `/${locale}/${slug}`;
  const { session, market } = await requireAccount(locale, slug, `${base}/account/business/${id}`);
  const db = defaultDb();
  const b = await getBusiness(db, session.claims, id);
  if (!b) notFound();
  const errands = await teamErrands(db, session.claims, id, 30);
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const admin = canManage(b.role) && b.status === 'active';
  const used = budgetUsed(b.limits, b.spentMinor);
  const left = budgetLeft(b.limits, b.spentMinor);
  const monthName = format.dateTime(new Date(`${b.month}-15T12:00:00Z`), { month: 'long', year: 'numeric', timeZone: market.timezone });
  const input = (m: bigint | null) => (m === null ? '' : minorToInput(m, market.currency.minorUnit, market.formatLocale));
  const section = 'mt-12 border-t border-line pt-6';
  // Business invoicing (22): admins see what's owed and the invoices; everyone sees how the team pays.
  const billing = await billingFor(db, { id: b.id, marketId: b.marketId, currency: market.currency.code });
  const invoices = b.role === 'admin' ? await listInvoices(db, session.claims, b.id) : [];
  const day = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeZone: market.timezone });

  return (
    <Container className="max-w-[48rem] py-14">
      <p><Link href={`${base}/account/business`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <h1 className="text-h1 text-balance">{b.name}</h1>
        <Badge tone={b.role === 'admin' ? 'accent' : 'neutral'} data-testid="my-role">{t(`business.roles.${b.role}`)}</Badge>
      </div>
      <p className="mt-2 text-body text-ink-2">{t(`business.roleHelp.${b.role}`)}</p>
      <div className="mt-4 flex flex-col gap-3">
        {b.status === 'closed' ? <Notice>{t('business.closedNotice')}</Notice> : null}
        {sp.ok && t.has(`business.ok.${sp.ok}`) ? <Notice tone="success">{t(`business.ok.${sp.ok}` as never)}</Notice> : null}
        {sp.err ? <Notice tone="danger">{t.has(`business.errors.${sp.err}`) ? t(`business.errors.${sp.err}` as never) : t('common.error')}</Notice> : null}
      </div>
      <div className="mt-6 flex flex-wrap gap-3">
        {canPost(b.role) && b.status === 'active' ? <Button asChild><Link href={`${base}/errands/new?business=${b.id}`}>{t('business.postFor')}</Link></Button> : null}
        <Button asChild variant="secondary"><Link href={`${base}/account/business/${b.id}/statement`}>{t('business.statementTitle')}</Link></Button>
      </div>

      {/* This month: a single headline figure, with the budget as a plain meter when there is one. */}
      <section aria-labelledby="month-h" className={section}>
        <h2 id="month-h" className="text-h3">{t('business.thisMonth', { month: monthName })}</h2>
        <p className="mt-3 text-h2 tabular-nums" data-testid="month-spent">{money(market, b.spentMinor)}</p>
        <p className="text-small text-ink-3">{t('business.spentHelp')}</p>
        {b.limits.monthlyBudgetMinor !== null && used !== null ? (
          <div className="mt-4 max-w-[28rem]">
            <div className="h-2 overflow-hidden rounded-full bg-sunken" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used * 100)}
              aria-label={t('business.budgetUsed', { percent: Math.round(used * 100) })}>
              <div className="h-full rounded-full" style={{ width: `${Math.max(used > 0 ? 2 : 0, used * 100)}%`, background: 'var(--chart-emphasis)' }} />
            </div>
            <p className="mt-2 text-small text-ink-2">
              {t('business.budgetLine', { budget: money(market, b.limits.monthlyBudgetMinor), left: money(market, left ?? 0n) })}
            </p>
          </div>
        ) : <p className="mt-3 text-small text-ink-3">{t('business.noBudget')}</p>}
        {b.limits.errandCapMinor !== null ? <p className="mt-1 text-small text-ink-2">{t('business.capLine', { cap: money(market, b.limits.errandCapMinor) })}</p> : null}
      </section>

      <section aria-labelledby="billing-h" className={section} data-testid="billing">
        <h2 id="billing-h" className="text-h3">{t('invoicing.title')}</h2>
        {billing.billing !== 'invoice' && invoices.length === 0 && billing.owedMinor === 0n ? <p className="mt-3 text-body text-ink-2">{t('invoicing.cardOnly')}</p> : null}
        {billing.billing === 'invoice' ? <p className="mt-3 text-body text-ink-2">{t('invoicing.onAccount', { days: billing.termsDays ?? 0 })}</p> : null}
        {billing.overdue ? <div className="mt-3"><Notice tone="danger">{t('invoicing.overdueNotice')}</Notice></div> : null}
        {b.role === 'admin' && (billing.billing === 'invoice' || billing.owedMinor !== 0n) ? (
          <dl className="mt-4 grid max-w-[32rem] grid-cols-2 gap-x-6 gap-y-2 text-body">
            <dt className="text-ink-2">{t('invoicing.owed')}</dt><dd className="tabular-nums text-end" data-testid="owed">{money(market, billing.owedMinor)}</dd>
            {billing.creditLimitMinor !== null ? <><dt className="text-ink-2">{t('invoicing.limit')}</dt><dd className="tabular-nums text-end">{money(market, billing.creditLimitMinor)}</dd></> : null}
            {billing.creditLimitMinor !== null ? <><dt className="text-ink-2">{t('invoicing.available')}</dt><dd className="tabular-nums text-end">{money(market, billing.creditLimitMinor > billing.owedMinor ? billing.creditLimitMinor - billing.owedMinor : 0n)}</dd></> : null}
          </dl>
        ) : null}
        {invoices.length > 0 ? (
          <ul className="mt-4 border-b border-line" data-testid="invoices">
            {invoices.map((i) => (
              <li key={i.id} className="border-t border-line">
                <Link href={`${base}/account/business/${b.id}/invoices/${i.id}`} className="flex min-h-11 flex-wrap items-center justify-between gap-3 py-3 hover:bg-sunken">
                  <span className="min-w-0">
                    <span className="block font-medium text-ink">{i.number}</span>
                    <span className="block text-small text-ink-3">{t('invoicing.dueOn', { date: day(i.dueAt) })}</span>
                  </span>
                  <span className="flex items-center gap-3">
                    <span className="tabular-nums text-ink">{money(market, i.amountMinor)}</span>
                    <Badge tone={i.status === 'paid' ? 'outline' : i.overdue ? 'accent' : 'neutral'}>{t(i.status === 'paid' ? 'invoicing.status.paid' : i.overdue ? 'invoicing.status.overdue' : 'invoicing.status.open')}</Badge>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : b.role === 'admin' && billing.billing === 'invoice' ? <p className="mt-3 text-small text-ink-3">{t('invoicing.noInvoices')}</p> : null}
      </section>

      <section aria-labelledby="errands-h" className={section}>
        <h2 id="errands-h" className="text-h3">{t('business.errandsTitle')}</h2>
        {errands.length === 0 ? <p className="mt-3 text-body text-ink-2">{t('business.noErrands')}</p> : (
          <ul className="mt-4 border-b border-line" data-testid="team-errands">
            {errands.map((e) => (
              <li key={e.id} className="border-t border-line">
                <Link href={`${base}/errands/${e.id}`} className="flex min-h-11 flex-wrap items-center justify-between gap-3 py-3 hover:bg-sunken">
                  <span className="min-w-0">
                    <span className="block font-medium text-ink">{e.title}</span>
                    <span className="block text-small text-ink-3">
                      {e.postedByYou ? t('business.postedByYou') : t('business.postedBy', { name: e.postedBy })}
                      {' · '}
                      {format.dateTime(e.publishedAt ?? e.createdAt, { dateStyle: 'medium', timeZone: market.timezone })}
                    </span>
                  </span>
                  <span className="flex items-center gap-3">
                    <span className="tabular-nums text-ink">{money(market, e.valueMinor)}</span>
                    <Badge tone={e.status === 'open' ? 'accent' : 'neutral'}>{t(`errandStatus.${e.status}`)}</Badge>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="team-h" className={section}>
        <h2 id="team-h" className="text-h3">{t('business.teamTitle')}</h2>
        <ul className="mt-4 border-b border-line" data-testid="team-members">
          {b.members.map((m) => (
            <li key={m.userId} className="flex flex-col gap-3 border-t border-line py-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="min-w-0">
                <span className="font-medium text-ink">{m.name || '—'}</span>
                {m.isYou ? <span className="text-small text-ink-3"> · {t('business.you')}</span> : null}
              </p>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {admin && !m.isYou ? (
                  <form action={changeRoleAction.bind(null, locale, slug, b.id, m.userId)} className="flex items-center gap-2">
                    <Select name="role" defaultValue={m.role} aria-label={t('business.roleFor', { name: m.name })} className="w-auto">
                      {BUSINESS_ROLES.map((r) => <option key={r} value={r}>{t(`business.roles.${r}`)}</option>)}
                    </Select>
                    <Button type="submit" variant="secondary">{t('business.saveRole')}</Button>
                  </form>
                ) : <Badge tone={m.role === 'admin' ? 'accent' : 'neutral'}>{t(`business.roles.${m.role}`)}</Badge>}
                {admin && !m.isYou ? (
                  <form action={removeMemberAction.bind(null, locale, slug, b.id, m.userId)}>
                    <Button type="submit" variant="ghost" aria-label={t('business.removeName', { name: m.name })}>{t('business.remove')}</Button>
                  </form>
                ) : null}
                {/* The only member closes the business instead (below), on purpose rather than by leaving. */}
                {m.isYou && b.members.length > 1 ? (
                  <form action={removeMemberAction.bind(null, locale, slug, b.id, m.userId)}>
                    <Button type="submit" variant="ghost">{t('business.leave')}</Button>
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ul>

        {admin ? (
          <>
            <form action={inviteAction.bind(null, locale, slug, b.id)} className="mt-6 grid gap-4 sm:grid-cols-[1fr_12rem_auto] sm:items-end" data-testid="invite-form">
              <Field id="invite-phone" label={t('business.invitePhone')}>
                <Input id="invite-phone" name="phone" type="tel" inputMode="tel" autoComplete="off" required aria-describedby="invite-phone-hint" />
              </Field>
              <Field id="invite-role" label={t('business.role')}>
                <Select id="invite-role" name="role" defaultValue="poster">
                  {BUSINESS_ROLES.map((r) => <option key={r} value={r}>{t(`business.roles.${r}`)}</option>)}
                </Select>
              </Field>
              <Button type="submit" variant="ink">{t('business.invite')}</Button>
              <p id="invite-phone-hint" className="text-small text-ink-3 sm:col-span-3">{t('business.inviteHint')}</p>
            </form>
            {b.invites.length ? (
              <>
                <h3 className="mt-8 text-small font-medium">{t('business.pendingInvites')}</h3>
                <ul className="mt-2 border-b border-line" data-testid="pending-invites">
                  {b.invites.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-line py-3">
                      <span className="text-small text-ink-2">
                        <span dir="ltr">{maskPhone(i.phoneE164)}</span> · {t(`business.roles.${i.role}`)} · {t('business.inviteExpires', { date: format.dateTime(i.expiresAt, { dateStyle: 'medium' }) })}
                      </span>
                      <form action={revokeInviteAction.bind(null, locale, slug, b.id, i.id)}>
                        <Button type="submit" variant="ghost">{t('business.revoke')}</Button>
                      </form>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        ) : null}
      </section>

      {admin ? (
        <section aria-labelledby="settings-h" id="settings" className={section}>
          <h2 id="settings-h" className="text-h3">{t('business.settingsTitle')}</h2>
          <form action={saveSettingsAction.bind(null, locale, slug, b.id)} className="mt-4 grid max-w-[28rem] gap-4">
            <Field id="biz-name" label={t('business.name')}>
              <Input id="biz-name" name="name" defaultValue={b.name} required minLength={NAME_MIN} maxLength={NAME_MAX} />
            </Field>
            <Field id="biz-budget" label={t('business.budgetLabel', { currency: market.currency.code })} hint={t('business.budgetHint')}>
              <Input id="biz-budget" name="budget" inputMode="decimal" defaultValue={input(b.limits.monthlyBudgetMinor)} aria-describedby="biz-budget-hint" />
            </Field>
            <Field id="biz-cap" label={t('business.capLabel', { currency: market.currency.code })} hint={t('business.capHint')}>
              <Input id="biz-cap" name="cap" inputMode="decimal" defaultValue={input(b.limits.errandCapMinor)} aria-describedby="biz-cap-hint" />
            </Field>
            <div><Button type="submit" variant="ink">{t('business.saveSettings')}</Button></div>
          </form>
        </section>
      ) : null}

      {admin ? (
        <section aria-labelledby="close-h" id="close" className={section}>
          <h2 id="close-h" className="text-h3">{t('business.closeTitle')}</h2>
          <p className="mt-2 text-body text-ink-2">{t('business.closeBody')}</p>
          <form action={closeBusinessAction.bind(null, locale, slug, b.id)} className="mt-4 flex flex-col gap-3">
            <Checkbox name="confirm" label={t('business.closeConfirm', { name: b.name })} required />
            <div><Button type="submit" variant="secondary">{t('business.close')}</Button></div>
          </form>
        </section>
      ) : null}
    </Container>
  );
}
