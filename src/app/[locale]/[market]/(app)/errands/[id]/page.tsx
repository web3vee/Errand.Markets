import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { currencySymbol } from '@/lib/money';
import { parseMarketPhone } from '@/lib/phone';
import { minorToInput } from '@/modules/errands/domain/amount';
import { feeScheduleFor, getErrandForParticipant, holdsPayment, stopAreas } from '@/modules/errands/service';
import { PriceSummary, rateLabel } from '@/ui/pricing/price-summary';
import { listErrandConversations, participantNames } from '@/modules/messaging/service';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Notice } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { fulfilmentMedia, hasRated, latestDispute, ratingsForErrand, ratingSummary } from '@/modules/errands/fulfilment';
import { providerMode } from '@/providers/registry';
import { paymentsForErrand, topupsForErrand } from '@/modules/payments/service';
import { quote } from '@/modules/pricing/domain/quote';
import { editPriceAction, publishDraftAction } from './actions';
import { FulfilmentPanel, ProofSection, TeamAdminPanel } from './fulfilment-panel';
import { PriceForm } from './price-form';
import { localized } from '@/lib/localized-text';
import { handoverCodeFor, handoverVerified, myActiveAlert } from '@/modules/safety/service';
import { CheckInPrompt, SafetyPanel } from './safety-panel';
import { RehirePanel } from './rehire-panel';
import { TipPanel } from './tip-panel';
import { NudgePanel } from './nudge-panel';
import { tipForErrand, tipLimitFor } from '@/modules/payments/tips';
import { tipPresets, tipWindowOpen } from '@/modules/payments/domain/tips';
import { ratingWindowOpen } from '@/modules/errands/domain/fulfilment';
import { isSaved } from '@/modules/rehire/service';
import { errandBusiness } from '@/modules/business/service';
import { chargedToBusiness } from '@/modules/payments/on-account';
import { canCopy } from '@/modules/errands/copy';
import { checkoutPreview } from '@/modules/growth/promos';
import { isErrandMuted } from '@/modules/notifications/service';
import { muteErrandAction } from './mute-actions';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('errands.detailTitle') };
}

export default async function ErrandDetail({ params, searchParams }: {
  params: Promise<{ locale: string; market: string; id: string }>;
  searchParams: Promise<{ posted?: string; held?: string; draft?: string; price?: string; error?: string; f?: string; ferr?: string; promo?: string; raise?: string }>;
}) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { account, session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/errands/${id}`);
  const db = defaultDb();
  const data = await getErrandForParticipant(db, session.claims, id); // RLS: customer, assigned Runner, admins
  if (!data) notFound();
  const { errand: e, stops, places, items, photos, events, category } = data;
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const isCustomer = e.customerId === account.id;
  const isRunner = e.runnerId === account.id;
  const areas = await stopAreas(db, id);
  // Business accounts (18): posted for a team the viewer is on (Runners are never told who posted, Q10).
  const team = isRunner ? null : await errandBusiness(db, session.claims, e.businessAccountId);
  // Business invoicing (22): the poster can charge it (and its top-ups) to the team instead of a card.
  const onAccount = isCustomer && team && team.billing === 'invoice' && team.status === 'active' && (team.role === 'admin' || team.role === 'poster')
    ? { name: team.name, charged: await chargedToBusiness(db, id) } : isCustomer && team ? { name: team.name, charged: await chargedToBusiness(db, id), only: true } : null;
  const threads = isCustomer || isRunner ? await listErrandConversations(db, session.claims, id) : [];
  const names = await participantNames(db, [...threads.map((c) => c.runnerId), ...(e.runnerId ? [e.runnerId] : []), ...(e.reservedFor ? [e.reservedFor] : []), e.customerId]);
  const when = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short', timeZone: market.timezone });
  const editable = isCustomer && (e.status === 'open' || e.status === 'draft') && e.reviewState !== 'pending_review';
  const myThread = threads.find((c) => (isRunner ? c.runnerId === account.id : c.runnerId === e.runnerId));
  const statusLabel = e.reviewState === 'pending_review' ? t('errandStatus.pending_review') : t(`errandStatus.${e.status}`);
  const row = 'border-t border-line py-4';
  // The fee schedule frozen at publication (or the current one for drafts).
  const fees = await feeScheduleFor(db, market.id, e.feeScheduleId);
  // Stage 5: fulfilment state for the panel.
  const role = isCustomer ? 'customer' as const : isRunner ? 'runner' as const : null;
  // Business accounts (18): an admin of the team, looking at a teammate's errand.
  const teamAdmin = !role && team?.role === 'admin' && team.status === 'active';
  const otherId = isCustomer ? e.runnerId : e.customerId;
  const sandbox = providerMode(market.code) === 'sandbox' && process.env.VERCEL_ENV !== 'production';
  const [proofPhotos, dispute, visibleRatings, otherRated, reputation] = await Promise.all([
    fulfilmentMedia(db, session.claims, id),
    latestDispute(db, session.claims, id),
    ratingsForErrand(db, session.claims, id),
    otherId ? hasRated(db, id, otherId) : Promise.resolve(false),
    ratingSummary(db, e.runnerId ? [e.runnerId] : []),
  ]);
  const myRating = visibleRatings.find((r) => r.raterId === account.id) ?? null;
  const theirRating = visibleRatings.find((r) => r.raterId === otherId) ?? null;
  const runnerRep = e.runnerId ? reputation.get(e.runnerId) : undefined;
  // Stage 6: what the customer pays, the cancellation fee (if set), and refunds.
  const totalMinor = quote({ currency: market.currency.code, minorUnit: market.currency.minorUnit, rounding: market.roundingMode,
    errandFeeMinor: e.priceMinor, itemEstimateMinor: e.itemEstimateMinor, fees, taxRules: [], priority: e.priority === 'priority' }).customerTotalMinor;
  // Promo code and credit (25): what the card would pay now. Nothing is reserved until checkout.
  const promoInput = (sp.promo ?? '').slice(0, 30);
  const preview = isCustomer && e.status === 'offer_accepted' ? await checkoutPreview(db, { customerId: account.id, errandId: e.id, totalMinor, code: promoInput || null }) : null;
  const payTotal = money(market, preview?.payMinor ?? totalMinor);
  const discount = preview ? {
    code: promoInput, problem: preview.problem, total: money(market, totalMinor),
    promo: preview.promoMinor > 0n ? money(market, preview.promoMinor) : null, credit: preview.creditMinor > 0n ? money(market, preview.creditMinor) : null,
  } : null;
  const cancelFee = fees.cancellationFeeMinor ? money(market, fees.cancellationFeeMinor) : null;
  const topups = role && e.requiresPurchase ? (await topupsForErrand(db, session.claims, id)).map((x) => ({ id: x.id, status: x.status, amount: money(market, x.amountMinor), note: x.note })) : [];
  const heldPayment = isCustomer && e.status === 'open' ? await holdsPayment(db, id) : false;
  // Safety (docs/architecture/15): the customer's handover code, whether it was used, the viewer's own alert.
  const [handover, handoverState, myAlert] = await Promise.all([
    isCustomer ? handoverCodeFor(db, session.claims, id) : Promise.resolve(null),
    role ? handoverVerified(db, id) : Promise.resolve(null),
    role ? myActiveAlert(db, session.claims, id) : Promise.resolve(null),
  ]);
  // Tips (20): the errand's tip and, for the customer, the limit.
  const tip = role && (e.status === 'confirmed' || e.status === 'paid_out') ? await tipForErrand(db, session.claims, id) : null;
  const tipMax = isCustomer && e.runnerId ? await tipLimitFor(db, e) : 0n;
  // One-tap tipping from the rating step: offered while the customer still has to rate and can tip.
  const rateTip = isCustomer && !myRating && tip?.status !== 'paid' && ratingWindowOpen(e.confirmedAt, new Date()) && tipWindowOpen(e, new Date())
    ? tipPresets(e.priceMinor, market.currency.minorUnit, tipMax).map((p) => ({ value: p.toString(), label: money(market, p) })) : null;
  // Notification settings (21): the viewer muted this errand's updates.
  const muted = role || teamAdmin ? await isErrandMuted(db, session.claims, id) : false;
  const refundRows = isCustomer ? (await paymentsForErrand(db, session.claims, id)).refunds.map((r) => ({ id: r.id, amount: money(market, r.amountMinor), status: r.status })) : [];

  return (
    <Container className="max-w-[48rem] py-12">
      <Link href={`/${locale}/${slug}/${isRunner ? 'runner/jobs' : team?.role && !isCustomer ? `account/business/${team.id}` : 'errands'}`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-small text-ink-3">{t(category.nameKey)}</p>
          <h1 className="text-h1 text-balance">{e.title}</h1>
        </div>
        <span className="flex flex-wrap gap-1.5">
          {e.priority === 'priority' ? <Badge tone="outline" data-testid="urgent-badge">{t('priority.badge')}</Badge> : null}
          <Badge tone={e.status === 'open' ? 'accent' : 'neutral'} data-testid="errand-status" data-status={e.status}>{statusLabel}</Badge>
        </span>
      </div>

      {team?.role ? (
        <p className="mt-3 text-small text-ink-2" data-testid="team-errand">
          {isCustomer ? t('business.errandForTeam', { business: team.name }) : t('business.errandForTeamBy', { business: team.name, name: names.get(e.customerId) ?? '' })}
          {' · '}
          <Link href={`/${locale}/${slug}/account/business/${team.id}`} className="underline">{t('business.viewTeam')}</Link>
        </p>
      ) : null}

      <div className="mt-6 flex flex-col gap-3">
        <CheckInPrompt e={e} role={role} locale={locale} slug={slug} />
        {sp.posted ? <Notice tone="success">{t('post.posted')}</Notice> : null}
        {sp.held || e.reviewState === 'pending_review' ? <Notice>{t('errands.reviewPending', { note: e.reviewNote ?? '' })}</Notice> : null}
        {e.reviewState === 'rejected' ? <Notice tone="danger">{t('errands.reviewRejected')}</Notice> : null}
        {sp.price ? <Notice tone="success">{t('errands.priceSaved')}</Notice> : null}
        {sp.raise === 'failed' ? <Notice tone="danger">{t('pricing.guide.raiseFailed')}</Notice> : null}
        {sp.error ? <Notice tone="danger">{t.has(`post.errors.${sp.error}`) ? t(`post.errors.${sp.error}` as never, { amount: '', labels: '' } as never) : t('common.error')}</Notice> : null}
        {sp.f === 'cancelled' ? <Notice tone="success">{t('fulfil.cancelled')}</Notice> : null}
        {sp.f === 'rated' ? <Notice tone="success">{t('fulfil.rated')}</Notice> : null}
        {sp.f === 'checked_in' ? <Notice tone="success">{t('safety.checkedIn')}</Notice> : null}
        {sp.f === 'runner_saved' ? <Notice tone="success">{t('rehire.saved')}</Notice> : null}
        {sp.f === 'opened' ? <Notice tone="success">{t('rehire.opened')}</Notice> : null}
        {sp.f === 'tipped' ? <Notice tone="success">{t('tips.sent')}</Notice> : null}
        {sp.ferr ? <Notice tone="danger">{t.has(`fulfil.errors.${sp.ferr}`) ? t(`fulfil.errors.${sp.ferr}` as never) : t.has(`rehire.errors.${sp.ferr}`) ? t(`rehire.errors.${sp.ferr}` as never) : t('common.error')}</Notice> : null}
      </div>

      {isCustomer && editable && !heldPayment ? <NudgePanel e={e} locale={locale} slug={slug} fmt={(m) => money(market, m, true)} /> : null}

      {role ? (
        <FulfilmentPanel e={e} role={role} locale={locale} slug={slug} market={market} sandbox={sandbox} otherName={otherId ? names.get(otherId) ?? '' : ''}
          dispute={dispute} myRating={myRating} theirRating={theirRating} theirRatingHidden={otherRated && !theirRating} now={new Date()}
          payTotal={payTotal} cancelFee={cancelFee} refundRows={refundRows} heldPayment={heldPayment} topups={topups} askHandover={!!handoverState && !handoverState.verified} onAccount={onAccount} discount={discount} rateTip={rateTip} />
      ) : null}

      {role && e.runnerId && !rateTip?.length ? (
        <TipPanel e={e} role={role} tip={tip} cap={tipMax} minorUnit={market.currency.minorUnit} fmt={(m) => money(market, m)}
          otherName={otherId ? names.get(otherId) ?? '' : ''} locale={locale} slug={slug} />
      ) : null}

      {isCustomer && canCopy(e.status) ? (
        <section aria-labelledby="again-h" className="mt-10 border-t border-line pt-6" data-testid="post-again">
          <h2 id="again-h" className="text-h3">{t('errands.againTitle')}</h2>
          <p className="mt-2 text-body text-ink-2">{t('errands.againHelp')}</p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button asChild variant="secondary"><Link href={`/${locale}/${slug}/errands/new?from=${e.id}`}>{t('errands.postAgain')}</Link></Button>
            <Button asChild variant="ghost"><Link href={`/${locale}/${slug}/errands/new?from=${e.id}&repeat=weekly`}>{t('errands.repeatWeekly')}</Link></Button>
          </div>
        </section>
      ) : null}

      {isCustomer ? (
        <RehirePanel e={e} locale={locale} slug={slug} timeZone={market.timezone} names={names}
          saved={!!e.runnerId && (e.status === 'confirmed' || e.status === 'paid_out') ? await isSaved(db, session.claims, e.runnerId) : false} />
      ) : null}

      {role ? (
        <SafetyPanel e={e} role={role} locale={locale} slug={slug} otherName={otherId ? names.get(otherId) ?? '' : ''} emergencyNumbers={market.emergencyNumbers}
          handover={handover} myAlert={myAlert} />
      ) : null}

      <dl className="mt-8 border-b border-line">
        <div className={row} id="price-row">
          <dt className="text-small text-ink-3">{t('errands.price')}</dt>
          <dd className="mt-1 text-h2 tabular-nums" data-testid="errand-price">{money(market, e.priceMinor)}</dd>
          {isCustomer && e.status === 'open' && e.guideLowMinor && e.guideHighMinor ? (
            <dd className="mt-1 text-small text-ink-3" data-testid="errand-guide">{t('pricing.guide.whenPosted', { low: money(market, e.guideLowMinor, true), high: money(market, e.guideHighMinor, true) })}</dd>
          ) : null}
          {editable && !heldPayment ? <dd><PriceForm action={editPriceAction.bind(null, locale, slug, id)} version={e.version} initial={minorToInput(e.priceMinor, market.currency.minorUnit, market.formatLocale)} symbol={currencySymbol(market.currency, market.formatLocale)} /></dd> : null}
        </div>
        <div className={row}>
          <dt className="text-small text-ink-3">{t('errands.when')}</dt>
          <dd className="mt-1">{e.windowKind === 'by_time' && e.windowEnd ? t('errands.by', { time: when(e.windowEnd) }) : t('errands.asap')}</dd>
          {e.status === 'open' && e.expiresAt ? <dd className="text-small text-ink-3">{t('errands.expires', { time: when(e.expiresAt) })}</dd> : null}
        </div>
        {e.description ? <div className={row}><dd className="whitespace-pre-line text-body">{e.description}</dd></div> : null}
        <div className={row}>
          <dt className="text-small text-ink-3">{t('errands.stops')}</dt>
          <dd>
            <ol className="mt-2 flex flex-col gap-4">
              {stops.map((s) => {
                const place = places.find((p) => p.id === s.placeId);
                const area = areas.find((a) => a.seq === s.seq);
                const phone = place?.contactPhoneE164 ? parseMarketPhone(place.contactPhoneE164, market.phoneRegions) : null;
                return (
                  <li key={s.seq}>
                    <p className="font-medium">{t(`stopKinds.${s.kind}`)} · {area ? localized(area.areaName, locale) : ''}</p>
                    {place ? (
                      <>
                        <p className="text-body text-ink-2">{place.landmark}</p>
                        {place.contactName || phone ? <p className="text-small text-ink-3">{t('errands.contact')}: {place.contactName ?? ''} {phone?.ok ? <a dir="ltr" href={`tel:${place.contactPhoneE164}`} className="underline">{phone.country === market.phoneRegions[0] ? phone.national : phone.international}</a> : null}</p> : null}
                      </>
                    ) : null}
                    {s.instructions ? <p className="text-small text-ink-2">{s.instructions}</p> : null}
                  </li>
                );
              })}
            </ol>
          </dd>
        </div>
        {items.length ? (
          <div className={row}>
            <dt className="text-small text-ink-3">{t('errands.items')}</dt>
            <dd>
              <ul className="mt-2">{items.map((i) => <li key={i.id} className="flex justify-between gap-4"><span>{i.qty} × {i.name}</span><span className="tabular-nums">{money(market, i.estUnitPriceMinor * BigInt(i.qty))}</span></li>)}</ul>
              <p className="mt-2 text-small text-ink-3">{t('errands.itemsTotal', { amount: money(market, e.itemEstimateMinor) })}</p>
            </dd>
          </div>
        ) : null}
        {photos.length ? (
          <div className={row}>
            <dt className="text-small text-ink-3">{t('errands.photos')}</dt>
            <dd className="mt-2 flex flex-wrap gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {photos.map((p) => <a key={p.id} href={`/api/media/${p.id}`}><img src={`/api/media/${p.id}`} alt="" width={p.width} height={p.height} loading="lazy" className="size-28 rounded-md border border-line object-cover" /></a>)}
            </dd>
          </div>
        ) : null}
      </dl>

      {teamAdmin ? <TeamAdminPanel e={e} locale={locale} slug={slug} poster={names.get(e.customerId) ?? ''} cancelFee={cancelFee} /> : null}
      {teamAdmin ? <ProofSection role="admin" photos={proofPhotos} e={e} market={market} /> : null}
      {role ? <ProofSection role={role} photos={proofPhotos} e={e} market={market} handoverVerified={e.completedAt && handoverState ? handoverState.verified : null} /> : null}

      {isCustomer ? (
        <div className="mt-6">
          <PriceSummary testId="errand-summary" errandFeeMinor={e.priceMinor} itemEstimateMinor={e.itemEstimateMinor} fees={fees} rounding={market.roundingMode}
            currency={market.currency} formatLocale={market.formatLocale} priority={e.priority === 'priority'}
            labels={{ title: t('pricing.title'), errandFee: t('pricing.errandFee'), serviceFee: t('pricing.serviceFee', { rate: rateLabel(fees.serviceFeeBps, market.formatLocale) }), items: t('pricing.items'), total: t('pricing.total'), note: t('pricing.whenPaid'), priorityFee: t('pricing.priorityFee', { rate: rateLabel(fees.priorityFeeBps, market.formatLocale) }) }} />
        </div>
      ) : null}

      {isCustomer && e.status === 'draft' && e.reviewState === 'none' ? (
        <form action={publishDraftAction.bind(null, locale, slug, id)} className="mt-6"><Button type="submit" size="lg">{t('errands.publish')}</Button></form>
      ) : null}

      {(isRunner || (isCustomer && e.runnerId)) && myThread ? (
        <section className="mt-10" aria-labelledby="runner-h">
          <h2 id="runner-h" className="text-h3">{isRunner ? t('nav.messages') : t('errands.runner')}</h2>
          <p className="mt-2 flex flex-wrap items-center gap-3">
            <span>{isRunner ? names.get(e.customerId) : names.get(e.runnerId!)}</span>
            {!isRunner ? <span className="text-small text-ink-3" data-testid="runner-rating">{runnerRep ? t('fulfil.ratingSummary', { avg: format.number(runnerRep.avg, { minimumFractionDigits: 1, maximumFractionDigits: 1 }), count: runnerRep.count }) : t('fulfil.noRatings')}</span> : null}
            <Button asChild variant="secondary"><Link href={`/${locale}/${slug}/messages/${myThread.id}`}>{t('errands.chat')}</Link></Button>
            {isCustomer && e.fundedAt ? <Link href={`/${locale}/${slug}/errands/${e.id}/receipt`} className="inline-flex min-h-11 items-center text-small underline" data-testid="receipt-link">{t('receipt.link')}</Link> : null}
            {!isRunner ? <Link href={`/${locale}/${slug}/runners/${e.runnerId}`} className="inline-flex min-h-11 items-center text-small underline" data-testid="runner-profile-link">{t('profile.see')}</Link> : null}
          </p>
        </section>
      ) : null}

      {isCustomer ? (
        <section className="mt-10" aria-labelledby="q-h">
          <h2 id="q-h" className="text-h3">{t('errands.questions')}</h2>
          {threads.filter((c) => c.runnerId !== e.runnerId).length === 0 ? <p className="mt-2 text-small text-ink-3">{t('errands.noQuestions')}</p> : (
            <ul className="mt-2 border-b border-line">
              {threads.filter((c) => c.runnerId !== e.runnerId).map((c) => (
                <li key={c.id} className="border-t border-line">
                  <Link href={`/${locale}/${slug}/messages/${c.id}`} className="flex min-h-11 items-center justify-between gap-3 py-2 hover:bg-sunken">
                    <span>{names.get(c.runnerId)}</span>{c.unread ? <Badge tone="accent">{t('chat.new')}</Badge> : null}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {isCustomer || isRunner ? (
        <p className="mt-10 text-small text-ink-2">
          {t('support.errandPrompt')}{' '}
          <Link href={`/${locale}/${slug}/support?errand=${id}`} className="underline" data-testid="errand-help">{t('support.errandLink')}</Link>
        </p>
      ) : null}

      {role || teamAdmin ? (
        <section id="mute" aria-labelledby="mute-h" className="mt-10 border-t border-line pt-6" data-testid="errand-mute">
          <h2 id="mute-h" className="text-h3">{t('errandMute.title')}</h2>
          <p className="mt-1 text-small text-ink-3">{muted ? t('errandMute.mutedBody') : t('errandMute.body')}</p>
          <form action={muteErrandAction.bind(null, locale, slug, id, !muted)} className="mt-3">
            <Button type="submit" variant="secondary">{muted ? t('errandMute.unmute') : t('errandMute.mute')}</Button>
          </form>
        </section>
      ) : null}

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
