import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { createPromo, listPromos, marketingSpend, PromoError, setPromoActive } from '@/modules/growth/promos';
import { referralProgram, referralStats, ReferralError, saveProgram } from '@/modules/growth/referrals';
import { minorToInput, parseAmountToMinor } from '@/modules/errands/domain/amount';
import { marketSource } from '@/modules/markets/source';
import { defaultDb, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { Input, Notice, Select } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';
import type { MarketRecord } from '@/modules/markets/source';

type Market = MarketRecord & { id: string };
const allMarkets = async () => (await marketSource().list()).filter((m): m is Market => !!m.id);

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminPromos.title') };
}

const back = (locale: string, q: string) => `/${locale}/admin/promos?${q}`;
const ids = (scope: 'all' | string[]) => (scope === 'all' ? null : scope);
const inScope = (scope: 'all' | string[], marketId: string) => scope === 'all' || scope.includes(marketId);
async function marketIn(scope: 'all' | string[], marketId: string) {
  const m = (await allMarkets()).find((x) => x.id === marketId);
  return m && inScope(scope, m.id) ? m : null;
}
const amount = (form: FormData, key: string, m: { currency: { minorUnit: number }; formatLocale: string }) => {
  const v = String(form.get(key) ?? '').trim();
  return v ? parseAmountToMinor(v, m.currency.minorUnit, m.formatLocale) : null;
};
const date = (form: FormData, key: string) => {
  const v = String(form.get(key) ?? '').trim();
  const d = v ? new Date(`${v}T00:00:00Z`) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/** Finance: a new promo code for one market. */
async function create(locale: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  const m = await marketIn(scope, String(form.get('market') ?? ''));
  if (!m) redirect(back(locale, 'error=not_found'));
  const kind = form.get('kind') === 'percent' ? 'percent' : 'fixed';
  const uses = Number(String(form.get('maxUses') ?? '').trim() || NaN);
  let q = 'created=1';
  try {
    await createPromo(defaultDb(), account.id, m.id, {
      code: String(form.get('code') ?? ''), kind, amountMinor: kind === 'fixed' ? amount(form, 'amount', m) : null,
      percentBps: kind === 'percent' ? Math.round(Number(form.get('percent')) * 100) || null : null, maxDiscountMinor: kind === 'percent' ? amount(form, 'maxDiscount', m) : null,
      startsAt: date(form, 'startsOn'), endsAt: date(form, 'endsOn'), maxUses: Number.isFinite(uses) ? uses : null,
      firstErrandOnly: form.get('firstOnly') === 'on', note: String(form.get('note') ?? '').trim() || null,
    });
  } catch (e) {
    if (!(e instanceof PromoError)) throw e;
    q = `error=${e.code}`;
  }
  redirect(back(locale, q));
}

async function toggle(locale: string, id: string, active: boolean) {
  'use server';
  const { scope } = await requireAdmin('finance');
  await setPromoActive(defaultDb(), id, ids(scope), active);
  redirect(back(locale, 'saved=1'));
}

/** Finance: referral rewards for one market. */
async function program(locale: string, marketId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  const m = await marketIn(scope, marketId);
  if (!m) redirect(back(locale, 'error=not_found'));
  let q = `saved=1#r-${marketId}`;
  try {
    await saveProgram(defaultDb(), account.id, m.id, {
      active: form.get('active') === 'on', rewardMinor: amount(form, 'reward', m), runnerBonusMinor: amount(form, 'bonus', m),
      runnerErrands: Number(form.get('runnerErrands')) || 0, maxPerReferrer: Number(form.get('maxPer')) || 0,
    });
  } catch (e) {
    if (!(e instanceof ReferralError)) throw e;
    q = `error=${e.code}#r-${marketId}`;
  }
  redirect(back(locale, q));
}

/** Promo codes, referral rewards and what they cost (docs/architecture/23). Finance only, within their markets. */
export default async function AdminPromos({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ created?: string; saved?: string; error?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('finance');
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const db = defaultDb();
  const markets = (await allMarkets()).filter((m) => inScope(scope, m.id));
  const byId = new Map(markets.map((m) => [m.id, m]));
  const since = new Date(Date.now() - 30 * 86_400_000);
  const [promos, spend, stats, programs] = await Promise.all([
    listPromos(db, ids(scope)), marketingSpend(db, ids(scope), since), referralStats(db, ids(scope)),
    Promise.all(markets.map(async (m) => [m.id, await referralProgram(db, m.id)] as const)),
  ]);
  const programBy = new Map(programs);
  const statsBy = new Map(stats.map((s) => [s.marketId, s]));
  const day = (d: Date | null, tz: string) => (d ? format.dateTime(d, { dateStyle: 'medium', timeZone: tz }) : '—');
  return (
    <Container className="max-w-[52rem] py-10">
      <h1 className="text-h1">{t('adminPromos.title')}</h1>
      <p className="mt-2 text-ink-2">{t('adminPromos.intro')}</p>
      {sp.created ? <div className="mt-4"><Notice tone="success">{t('adminPromos.created')}</Notice></div> : null}
      {sp.saved ? <div className="mt-4"><Notice tone="success">{t('adminPromos.saved')}</Notice></div> : null}
      {sp.error ? <div className="mt-4"><Notice tone="danger">{t.has(`adminPromos.errors.${sp.error}`) ? t(`adminPromos.errors.${sp.error}` as never) : t('common.error')}</Notice></div> : null}

      <section className="mt-8" aria-labelledby="spend">
        <h2 id="spend" className="text-h3">{t('adminPromos.spendTitle')}</h2>
        {spend.length === 0 ? <p className="mt-2 text-small text-ink-2">{t('adminPromos.spendNone')}</p> : (
          <table className="mt-3 w-full text-small" data-testid="marketing-spend">
            <thead><tr className="text-left text-ink-3"><th className="py-1 font-normal">{t('adminPromos.market')}</th><th className="py-1 font-normal">{t('adminPromos.kindCol')}</th><th className="py-1 text-right font-normal">{t('adminPromos.net')}</th></tr></thead>
            <tbody>
              {spend.map((r) => {
                const m = byId.get(r.marketId);
                return m ? (
                  <tr key={`${r.marketId}-${r.kind}`} className="border-t border-line">
                    <td className="py-1.5">{localized(m.name, locale)}</td>
                    <td className="py-1.5">{t.has(`adminPromos.kinds.${r.kind}`) ? t(`adminPromos.kinds.${r.kind}` as never) : r.kind}</td>
                    <td className="py-1.5 text-right tabular-nums">{money(m, r.netMinor)}</td>
                  </tr>
                ) : null;
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="mt-10" aria-labelledby="referrals">
        <h2 id="referrals" className="text-h3">{t('adminPromos.referralsTitle')}</h2>
        <p className="mt-1 text-small text-ink-2">{t('adminPromos.referralsHelp')}</p>
        <ul className="mt-3 border-t border-line">
          {markets.map((m) => {
            const p = programBy.get(m.id);
            const s = statsBy.get(m.id);
            return (
              <li key={m.id} id={`r-${m.id}`} className="flex flex-col gap-3 border-b border-line py-4 text-small" data-testid="referral-program">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-body">{localized(m.name, locale)}</span>
                  <Badge tone={p?.active ? 'accent' : 'neutral'}>{t(p?.active ? 'adminPromos.on' : 'adminPromos.off')}</Badge>
                </span>
                <span className="text-ink-3">{t('adminPromos.referralStats', { invited: s?.invited ?? 0, rewarded: s?.rewarded ?? 0, runners: s?.runnerRewarded ?? 0 })}</span>
                <form action={program.bind(null, locale, m.id)} className="grid gap-3 sm:grid-cols-2">
                  <label className="flex items-center gap-2 sm:col-span-2"><input type="checkbox" name="active" defaultChecked={p?.active ?? false} className="size-5" />{t('adminPromos.programOn')}</label>
                  <label className="flex flex-col gap-1">{t('adminPromos.reward', { currency: m.currency.code })}
                    <Input name="reward" inputMode="decimal" autoComplete="off" defaultValue={p?.rewardMinor ? minorToInput(p.rewardMinor, m.currency.minorUnit, m.formatLocale) : ''} />
                  </label>
                  <label className="flex flex-col gap-1">{t('adminPromos.bonus', { currency: m.currency.code })}
                    <Input name="bonus" inputMode="decimal" autoComplete="off" defaultValue={p?.runnerBonusMinor ? minorToInput(p.runnerBonusMinor, m.currency.minorUnit, m.formatLocale) : ''} />
                  </label>
                  <label className="flex flex-col gap-1">{t('adminPromos.runnerErrands')}
                    <Input name="runnerErrands" type="number" min={1} max={50} defaultValue={p?.runnerErrands ?? 3} />
                  </label>
                  <label className="flex flex-col gap-1">{t('adminPromos.maxPer')}
                    <Input name="maxPer" type="number" min={1} max={1000} defaultValue={p?.maxPerReferrer ?? 50} />
                  </label>
                  <span className="sm:col-span-2"><SubmitButton variant="secondary">{t('adminPromos.saveProgram')}</SubmitButton></span>
                </form>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="mt-10" aria-labelledby="new-code">
        <h2 id="new-code" className="text-h3">{t('adminPromos.newTitle')}</h2>
        <form action={create.bind(null, locale)} className="mt-3 grid gap-3 text-small sm:grid-cols-2" data-testid="new-promo">
          <label className="flex flex-col gap-1">{t('adminPromos.market')}
            <Select name="market" required>{markets.map((m) => <option key={m.id} value={m.id}>{localized(m.name, locale)} ({m.currency.code})</option>)}</Select>
          </label>
          <label className="flex flex-col gap-1">{t('adminPromos.code')}
            <Input name="code" required minLength={3} maxLength={20} autoComplete="off" autoCapitalize="characters" />
          </label>
          <label className="flex flex-col gap-1">{t('adminPromos.kind')}
            <Select name="kind" defaultValue="fixed"><option value="fixed">{t('adminPromos.fixed')}</option><option value="percent">{t('adminPromos.percent')}</option></Select>
          </label>
          <label className="flex flex-col gap-1">{t('adminPromos.amount')}<Input name="amount" inputMode="decimal" autoComplete="off" /></label>
          <label className="flex flex-col gap-1">{t('adminPromos.percentLabel')}<Input name="percent" type="number" min={1} max={100} step="any" /></label>
          <label className="flex flex-col gap-1">{t('adminPromos.maxDiscount')}<Input name="maxDiscount" inputMode="decimal" autoComplete="off" /></label>
          <label className="flex flex-col gap-1">{t('adminPromos.startsOn')}<Input name="startsOn" type="date" /></label>
          <label className="flex flex-col gap-1">{t('adminPromos.endsOn')}<Input name="endsOn" type="date" /></label>
          <label className="flex flex-col gap-1">{t('adminPromos.maxUses')}<Input name="maxUses" type="number" min={1} /></label>
          <label className="flex flex-col gap-1">{t('adminPromos.note')}<Input name="note" maxLength={200} autoComplete="off" /></label>
          <label className="flex items-center gap-2 sm:col-span-2"><input type="checkbox" name="firstOnly" className="size-5" />{t('adminPromos.firstOnly')}</label>
          <p className="text-ink-3 sm:col-span-2">{t('adminPromos.newHelp')}</p>
          <span className="sm:col-span-2"><SubmitButton>{t('adminPromos.create')}</SubmitButton></span>
        </form>
      </section>

      <section className="mt-10" aria-labelledby="codes">
        <h2 id="codes" className="text-h3">{t('adminPromos.codesTitle')}</h2>
        {promos.length === 0 ? <p className="mt-2 text-ink-2">{t('adminPromos.none')}</p> : (
          <ul className="mt-3 border-t border-line" data-testid="promo-codes">
            {promos.map((p) => {
              const m = byId.get(p.marketId);
              if (!m) return null;
              const value = p.kind === 'fixed' ? money(m, p.amountMinor ?? 0n)
                : `${format.number((p.percentBps ?? 0) / 100)} %${p.maxDiscountMinor ? ` (${t('adminPromos.upTo', { amount: money(m, p.maxDiscountMinor) })})` : ''}`;
              return (
                <li key={p.id} className="flex flex-col gap-2 border-b border-line py-4 text-small" data-testid="promo-code">
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-medium text-body">{p.code}</span>
                    <Badge tone={p.active ? 'accent' : 'outline'}>{t(p.active ? 'adminPromos.active' : 'adminPromos.inactive')}</Badge>
                  </span>
                  <span className="text-ink-2">
                    {localized(m.name, locale)} · {value}{p.firstErrandOnly ? ` · ${t('adminPromos.firstOnlyShort')}` : ''}
                  </span>
                  <span className="text-ink-3 tabular-nums">
                    {t('adminPromos.usage', { uses: p.uses, max: p.maxUses ?? 0, limited: p.maxUses === null ? 'no' : 'yes', given: money(m, p.givenMinor) })}
                    {' · '}{t('adminPromos.window', { from: day(p.startsAt, m.timezone), to: day(p.endsAt, m.timezone) })}
                  </span>
                  {p.note ? <span className="text-ink-3">{p.note}</span> : null}
                  <form action={toggle.bind(null, locale, p.id, !p.active)}>
                    <SubmitButton variant="secondary">{t(p.active ? 'adminPromos.deactivate' : 'adminPromos.activate')}</SubmitButton>
                  </form>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </Container>
  );
}
