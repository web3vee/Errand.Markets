import { getFormatter, getTranslations } from 'next-intl/server';
import { currencySymbol } from '@/lib/money';
import type { MarketRecord } from '@/modules/markets/source';
import { DISPUTABLE_STATUSES, DISPUTE_REASONS, itemDifferenceMinor, ratingWindowEnds, ratingWindowOpen } from '@/modules/errands/domain/fulfilment';
import type { errands, disputes, ratings } from '../../../../../../../db/schema';
import { money } from '@/server/format';
import { Input, Notice, Radio, Select, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { CompleteForm } from './complete-form';
import {
  cancelAction, chargeToBusinessAction, chargeTopupToBusinessAction, completeAction, declineTopupAction, payTopupAction, requestTopupAction, confirmAction, disputeAction, rateAction, payAction, startAction, withdrawAction,
} from './fulfil-actions';

type Errand = typeof errands.$inferSelect;
type Dispute = typeof disputes.$inferSelect;
type Rating = typeof ratings.$inferSelect;
type Market = MarketRecord & { id: string };

export const stars = (n: number) => '★'.repeat(n) + '☆'.repeat(5 - n);

/**
 * The "what happens next" block on the errand page, for the customer or the assigned Runner.
 * Forms post to server actions that re-check everything; this only decides what to offer.
 */
export async function FulfilmentPanel({ e, role, locale, slug, market, sandbox, otherName, dispute, myRating, theirRating, theirRatingHidden, now, payTotal, cancelFee, refundRows, heldPayment, topups, askHandover, onAccount = null, discount = null, rateTip = null }: {
  e: Errand; role: 'customer' | 'runner'; locale: string; slug: string; market: Market; sandbox: boolean; otherName: string;
  dispute: Dispute | null; myRating: Rating | null; theirRating: Rating | null; theirRatingHidden: boolean; now: Date;
  /** Customer total from the quote, formatted. */ payTotal: string;
  /** Formatted fixed cancellation fee, or null when the market hasn't set one (Q5). */ cancelFee: string | null;
  refundRows: { id: string; amount: string; status: string }[];
  /** The errand still holds the customer's money (e.g. reopened after a paid back-out). */ heldPayment: boolean;
  topups: { id: string; status: string; amount: string; note: string | null }[];
  /** Ask the Runner for the customer's handover code when they mark it done (docs/architecture/15). */ askHandover: boolean;
  /**
   * Business invoicing (22): the team it was posted for. `charged`: paid on the team's account (top-ups go
   * there too); `only`: the team exists but can't be charged by this person (show nothing extra).
   */ onAccount?: { name: string; charged: boolean; only?: boolean } | null;
  /** Promo code and credit (25): the full price, what was taken off, and why a typed code didn't work. */
  discount?: { code: string; problem: string | null; total: string; promo: string | null; credit: string | null } | null;
  /** Tips (20): suggested amounts to offer in the rating form, when the customer can still tip. */
  rateTip?: { value: string; label: string }[] | null;
}) {
  const t = await getTranslations('fulfil');
  const tAll = await getTranslations();
  const format = await getFormatter();
  const when = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short', timeZone: market.timezone });
  const bind = <A extends unknown[], R>(fn: (locale: string, slug: string, id: string, ...rest: A) => R) => fn.bind(null, locale, slug, e.id);
  const isCustomer = role === 'customer';
  const s = e.status;
  const blocks: React.ReactNode[] = [];

  // ── Status message ──
  if (isCustomer && s === 'open' && heldPayment) blocks.push(<Notice key="held" tone="success">{t('reopenedPaid')}</Notice>);
  if (s === 'offer_accepted') blocks.push(<Notice key="m">{isCustomer ? tAll('errands.awaitingPayment', { runner: otherName }) : tAll('runnerMarket.waitingPayment')}</Notice>);
  if (s === 'funded') blocks.push(<Notice key="m" tone="success">{isCustomer ? t('paidCustomer', { runner: otherName }) : t('runnerPaid')}</Notice>);
  if (isCustomer && onAccount?.charged && s !== 'offer_accepted') blocks.push(<Notice key="acct">{t('chargedBusiness', { business: onAccount.name })}</Notice>);
  if (s === 'in_progress') blocks.push(<Notice key="m">{isCustomer ? t('inProgressCustomer', { runner: otherName }) : t('inProgressRunner')}</Notice>);
  if (s === 'completed_pending_confirmation' && e.autoReleaseAt) {
    blocks.push(<Notice key="m" tone={isCustomer ? 'success' : 'neutral'}>{isCustomer ? t('awaitingConfirmCustomer', { runner: otherName, time: when(e.autoReleaseAt) }) : t('awaitingConfirmRunner', { time: when(e.autoReleaseAt) })}</Notice>);
  }
  if (s === 'disputed') blocks.push(<Notice key="m">{t('disputeOpen')}</Notice>);
  if ((s === 'confirmed' || s === 'paid_out') && dispute?.outcome === 'release_runner') blocks.push(<Notice key="m">{t('disputeResolvedRelease')}</Notice>);
  else if (s === 'confirmed' || s === 'paid_out') blocks.push(<Notice key="m" tone="success">{isCustomer ? t('confirmedCustomer') : t('confirmedRunner')}</Notice>);
  if (s === 'refunded' && dispute?.outcome === 'refund_customer') blocks.push(<Notice key="m">{t('disputeResolvedRefund')}</Notice>);

  // ── Primary action ──
  if (isCustomer && s === 'offer_accepted') {
    blocks.push(
      <div key="pay" className="flex flex-col gap-2">
        {discount && (discount.promo || discount.credit) ? (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-small" data-testid="pay-breakdown">
            <dt className="text-ink-2">{t('payFull')}</dt><dd className="text-right tabular-nums">{discount.total}</dd>
            {discount.promo ? <><dt className="text-ink-2">{t('payPromo', { code: discount.code.toUpperCase() })}</dt><dd className="text-right tabular-nums">−{discount.promo}</dd></> : null}
            {discount.credit ? <><dt className="text-ink-2">{t('payCredit')}</dt><dd className="text-right tabular-nums">−{discount.credit}</dd></> : null}
          </dl>
        ) : null}
        <form action={bind(payAction)}>
          <input type="hidden" name="promo" value={discount?.promo ? discount.code : ''} />
          <SubmitButton size="lg">{t('pay', { amount: payTotal })}</SubmitButton>
        </form>
        {discount ? (
          <form method="get" className="flex flex-wrap items-end gap-2" data-testid="promo-form">
            <label htmlFor="promo" className="sr-only">{t('promoLabel')}</label>
            <Input id="promo" name="promo" defaultValue={discount.code} placeholder={t('promoLabel')} autoCapitalize="characters" maxLength={30} className="max-w-48" />
            <SubmitButton variant="secondary">{t('promoApply')}</SubmitButton>
          </form>
        ) : null}
        {discount?.problem ? <Notice tone="danger">{t(`errors.${discount.problem}`)}</Notice> : null}
        {discount?.promo ? <Notice tone="success">{t('promoApplied', { code: discount.code.toUpperCase(), amount: discount.promo })}</Notice> : null}
        {onAccount && !onAccount.only ? (
          <form action={bind(chargeToBusinessAction)}><SubmitButton variant="secondary" data-testid="charge-business">{t('chargeBusiness', { business: onAccount.name, amount: payTotal })}</SubmitButton></form>
        ) : null}
        <p className="text-small text-ink-3">{sandbox ? t('paySandboxNote') : t('payNote')}</p>
      </div>,
    );
  }
  if (!isCustomer && s === 'funded') blocks.push(<form key="start" action={bind(startAction)}><SubmitButton size="lg">{t('start')}</SubmitButton></form>);
  // ── Item top-ups (Q17/Q18), shopping errands while in progress ──
  const latestTopup = topups[0];
  if (s === 'in_progress' && e.requiresPurchase && latestTopup) {
    const a = { amount: latestTopup.amount };
    const open = latestTopup.status === 'requested' || latestTopup.status === 'approved';
    if (isCustomer && open) {
      blocks.push(
        <section key="topup" className="flex flex-col gap-3 rounded-md border border-accent bg-accent-soft p-4" data-testid="topup-request">
          <p className="font-medium">{t('topupAsk', a)}</p>
          {latestTopup.note ? <p className="text-small text-ink-2">“{latestTopup.note}”</p> : null}
          <div className="flex flex-wrap gap-3">
            {onAccount?.charged && !onAccount.only ? (
              <form action={chargeTopupToBusinessAction.bind(null, locale, slug, e.id, latestTopup.id)}><SubmitButton data-testid="charge-topup-business">{t('topupChargeBusiness', { ...a, business: onAccount.name })}</SubmitButton></form>
            ) : null}
            <form action={payTopupAction.bind(null, locale, slug, e.id, latestTopup.id)}><SubmitButton variant={onAccount?.charged && !onAccount.only ? 'secondary' : undefined}>{t('topupPay', a)}</SubmitButton></form>
            <form action={declineTopupAction.bind(null, locale, slug, e.id, latestTopup.id)}><SubmitButton variant="secondary">{t('topupDecline')}</SubmitButton></form>
          </div>
          <p className="text-small text-ink-3">{t('topupDeclineHelp')}</p>
        </section>,
      );
    } else {
      const msg = open ? t('topupWaiting', a)
        : latestTopup.status === 'paid' ? (isCustomer ? t('topupPaidCustomer', a) : t('topupPaidRunner', a))
        : latestTopup.status === 'declined' ? (isCustomer ? t('topupDeclinedCustomer', a) : t('topupDeclinedRunner', a)) : null;
      if (msg) blocks.push(<Notice key="topup" tone={latestTopup.status === 'paid' ? 'success' : 'neutral'}>{msg}</Notice>);
    }
  }
  if (!isCustomer && s === 'in_progress') {
    blocks.push(
      <div key="complete" className="rounded-md border border-line p-4">
        <CompleteForm action={bind(completeAction)} requiresPurchase={e.requiresPurchase} estimateLabel={money(market, e.itemEstimateMinor)}
          symbol={currencySymbol(market.currency, market.formatLocale)} askHandover={askHandover} />
      </div>,
    );
    if (e.requiresPurchase && !(latestTopup && (latestTopup.status === 'requested' || latestTopup.status === 'approved'))) {
      blocks.push(
        <details key="ask-topup" className="rounded-md border border-line p-4">
          <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium">{t('topupTitle')}</summary>
          <form action={bind(requestTopupAction)} className="mt-3 flex flex-col gap-3">
            <p className="text-small text-ink-3">{t('topupLead')}</p>
            <label className="flex flex-col gap-1.5 text-small font-medium">{t('topupAmount')} ({currencySymbol(market.currency, market.formatLocale)})
              <Input name="amount" inputMode="decimal" required dir="ltr" className="w-44 text-start tabular-nums" />
            </label>
            <label className="flex flex-col gap-1.5 text-small font-medium">{t('topupNote')}<Textarea name="note" maxLength={300} rows={2} /></label>
            <SubmitButton variant="secondary" className="self-start">{t('topupSubmit')}</SubmitButton>
          </form>
        </details>,
      );
    }
  }
  if (isCustomer && s === 'completed_pending_confirmation') blocks.push(<form key="confirm" action={bind(confirmAction)}><SubmitButton size="lg">{t('confirm')}</SubmitButton></form>);

  // ── Ratings (after confirmation) ──
  if ((s === 'confirmed' || s === 'paid_out') && e.confirmedAt) {
    const open = ratingWindowOpen(e.confirmedAt, now);
    blocks.push(
      <section key="rate" aria-labelledby="rate-h" className="flex flex-col gap-3 rounded-md border border-line p-4">
        <h3 id="rate-h" className="text-h3">{t('rateTitle', { name: otherName })}</h3>
        {myRating ? (
          <p data-testid="my-rating"><span className="text-small text-ink-3">{t('yourRating')}: </span><span aria-label={t('stars', { count: myRating.stars })}>{stars(myRating.stars)}</span>{myRating.comment ? ` · ${myRating.comment}` : ''}</p>
        ) : open ? (
          <form action={bind(rateAction)} className="flex flex-col gap-3">
            <p className="text-small text-ink-3">{t('rateLead', { time: when(ratingWindowEnds(e.confirmedAt)) })}</p>
            <fieldset className="flex flex-col gap-2">
              <legend className="sr-only">{t('rateTitle', { name: otherName })}</legend>
              {[5, 4, 3, 2, 1].map((n) => <Radio key={n} name="stars" value={n} required label={<span><span aria-hidden>{stars(n)}</span> <span className="text-small text-ink-3">{t('stars', { count: n })}</span></span>} />)}
            </fieldset>
            <label className="flex flex-col gap-1.5 text-small font-medium">{t('comment')}<Textarea name="comment" maxLength={500} rows={2} /></label>
            {isCustomer && rateTip?.length ? (
              <fieldset className="flex flex-col gap-2" data-testid="rate-tip">
                <legend className="flex items-center gap-2 text-small font-medium">
                  {tAll('tips.rateTipTitle', { name: otherName })}
                  <Badge tone="outline" data-testid="rate-tip-optional">{tAll('tips.optional')}</Badge>
                </legend>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Radio name="tip" value="" defaultChecked label={tAll('tips.rateTipNone')} />
                  {rateTip.map((p) => <Radio key={p.value} name="tip" value={p.value} label={p.label} />)}
                </div>
                <p className="text-small text-ink-3">{tAll('tips.rateTipNote', { name: otherName })}</p>
              </fieldset>
            ) : null}
            <SubmitButton className="self-start">{t('rateSubmit')}</SubmitButton>
          </form>
        ) : <p className="text-small text-ink-3">{t('rateClosed')}</p>}
        {theirRating ? (
          <p data-testid="their-rating"><span className="text-small text-ink-3">{t('theirRating', { name: otherName })}: </span><span aria-label={t('stars', { count: theirRating.stars })}>{stars(theirRating.stars)}</span>{theirRating.comment ? ` · ${theirRating.comment}` : ''}</p>
        ) : theirRatingHidden ? <p className="text-small text-ink-3">{t('ratingHidden', { name: otherName })}</p> : null}
      </section>,
    );
  }

  // ── Refunds (customer) ──
  if (isCustomer && refundRows.length) {
    blocks.push(
      <section key="refunds" aria-labelledby="refunds-h" className="rounded-md border border-line p-4 text-small" data-testid="refunds">
        <h3 id="refunds-h" className="font-medium">{t('refundsTitle')}</h3>
        <ul className="mt-2 flex flex-col gap-1">
          {refundRows.map((r) => <li key={r.id} className="flex justify-between gap-3"><span className="tabular-nums">{r.amount}</span><span className="text-ink-3">{t(`refundStatus.${r.status}` as never)}</span></li>)}
        </ul>
      </section>,
    );
  }

  // ── Secondary: cancel / withdraw / dispute ──
  const secondary: React.ReactNode[] = [];
  const paidCancel = s === 'funded' || (s === 'in_progress' && !e.requiresPurchase);
  if (isCustomer && (s === 'draft' || s === 'open' || s === 'offer_accepted' || paidCancel)) {
    secondary.push(
      <details key="cancel" className="border-t border-line pt-2">
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-small text-ink-2 underline">{t('cancel')}</summary>
        <form action={bind(cancelAction)} className="mt-2 flex flex-col items-start gap-2">
          <p className="text-small text-ink-3">{heldPayment && s === 'open' ? t('cancelReopenedHelp') : !paidCancel ? t('cancelHelp') : cancelFee ? t('cancelPaidFee', { fee: cancelFee }) : t('cancelPaidFree')}</p>
          <SubmitButton variant="secondary">{t('cancelConfirm')}</SubmitButton>
        </form>
      </details>,
    );
  }
  const paidWithdraw = s === 'funded' || (s === 'in_progress' && !e.requiresPurchase);
  if (!isCustomer && (s === 'offer_accepted' || paidWithdraw)) {
    secondary.push(
      <details key="withdraw" className="border-t border-line pt-2">
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-small text-ink-2 underline">{t('withdraw')}</summary>
        <form action={bind(withdrawAction)} className="mt-2 flex flex-col items-start gap-2">
          <p className="text-small text-ink-3">{paidWithdraw ? t('withdrawPaidHelp') : t('withdrawHelp')}</p>
          <SubmitButton variant="secondary">{t('withdraw')}</SubmitButton>
        </form>
      </details>,
    );
  }
  if (DISPUTABLE_STATUSES.includes(s)) {
    secondary.push(
      <details key="dispute" className="border-t border-line pt-2">
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-small text-ink-2 underline">{t('disputeTitle')}</summary>
        <form action={bind(disputeAction)} className="mt-2 flex flex-col gap-3">
          <p className="text-small text-ink-3">{t('disputeLead')}</p>
          <label className="flex flex-col gap-1.5 text-small font-medium">{t('disputeReason')}
            <Select name="reason" required defaultValue="">{[<option key="" value="" disabled>—</option>, ...DISPUTE_REASONS.map((r) => <option key={r} value={r}>{t(`reasons.${r}`)}</option>)]}</Select>
          </label>
          <label className="flex flex-col gap-1.5 text-small font-medium">{t('disputeDetails')}<Textarea name="details" maxLength={1000} rows={3} /></label>
          <SubmitButton variant="secondary" className="self-start">{t('disputeSubmit')}</SubmitButton>
        </form>
      </details>,
    );
  }

  if (!blocks.length && !secondary.length) return null;
  return (
    <section aria-label={t('panelLabel')} className="mt-6 flex flex-col gap-4" data-testid="fulfilment-panel">
      {blocks}
      {secondary.length ? <div className="flex flex-col">{secondary}</div> : null}
    </section>
  );
}

/** Proof + receipt photos and what was spent on items (shown once the Runner marks the errand done). */
/**
 * Business accounts (18): an admin of the team the errand was posted for, who didn't post it, can confirm
 * it once it's done or cancel it (as its poster could). The poster is told.
 */
export async function TeamAdminPanel({ e, locale, slug, poster, cancelFee }: { e: Errand; locale: string; slug: string; poster: string; cancelFee: string | null }) {
  const t = await getTranslations('fulfil');
  const s = e.status;
  const paidCancel = s === 'funded' || (s === 'in_progress' && !e.requiresPurchase);
  const canConfirm = s === 'completed_pending_confirmation';
  const canCancel = s === 'draft' || s === 'open' || s === 'offer_accepted' || paidCancel;
  if (!canConfirm && !canCancel) return null;
  return (
    <section className="mt-6 flex flex-col gap-3 rounded-md border border-line p-4" aria-labelledby="team-admin-h" data-testid="team-admin-panel">
      <h2 id="team-admin-h" className="text-h3">{t('teamAdminTitle')}</h2>
      <p className="text-small text-ink-2">{t('teamAdminLead', { name: poster })}</p>
      {canConfirm ? (
        <form action={confirmAction.bind(null, locale, slug, e.id)}><SubmitButton size="lg">{t('confirm')}</SubmitButton></form>
      ) : null}
      {canCancel ? (
        <details className="border-t border-line pt-2">
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-small text-ink-2 underline">{t('cancel')}</summary>
          <form action={cancelAction.bind(null, locale, slug, e.id)} className="mt-2 flex flex-col items-start gap-2">
            <p className="text-small text-ink-3">{!paidCancel ? t('cancelHelp') : cancelFee ? t('cancelPaidFee', { fee: cancelFee }) : t('cancelPaidFree')}</p>
            <SubmitButton variant="secondary">{t('cancelConfirm')}</SubmitButton>
          </form>
        </details>
      ) : null}
    </section>
  );
}

export async function ProofSection({ role, photos, e, market, handoverVerified = null }: {
  role: 'customer' | 'runner' | 'admin'; photos: { id: string; kind: string; width: number; height: number }[]; e: Errand; market: Market;
  /** Whether the handover was confirmed with the customer's code; null when there's nothing to say. */ handoverVerified?: boolean | null;
}) {
  if (!photos.length && e.itemActualMinor === null) return null;
  const t = await getTranslations('fulfil');
  const ts = await getTranslations('safety');
  const proofs = photos.filter((p) => p.kind === 'proof');
  const receipts = photos.filter((p) => p.kind === 'receipt');
  const diff = e.itemActualMinor !== null ? itemDifferenceMinor(e.itemEstimateMinor, e.itemActualMinor) : 0n;
  const img = (p: { id: string; width: number; height: number }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <a key={p.id} href={`/api/media/${p.id}`}><img src={`/api/media/${p.id}`} alt="" width={p.width} height={p.height} loading="lazy" className="size-28 rounded-md border border-line object-cover" /></a>
  );
  return (
    <section className="mt-6 flex flex-col gap-3" aria-labelledby="proof-h" data-testid="proof-section">
      <h2 id="proof-h" className="text-h3">{role === 'runner' ? t('proofTitleRunner') : t('proofTitle')}</h2>
      {handoverVerified !== null ? (
        <p className="text-small text-ink-2" data-testid="handover-result" data-verified={handoverVerified}>{handoverVerified ? ts('handoverVerified') : ts('handoverNotVerified')}</p>
      ) : null}
      {proofs.length ? <div className="flex flex-wrap gap-3">{proofs.map(img)}</div> : null}
      {receipts.length ? <><h3 className="text-small font-medium">{t('receiptTitle')}</h3><div className="flex flex-wrap gap-3">{receipts.map(img)}</div></> : null}
      {e.itemActualMinor !== null ? (
        <p className="text-small text-ink-2">
          {t('itemsSpent', { actual: money(market, e.itemActualMinor), estimate: money(market, e.itemEstimateMinor) })}
          {diff > 0n ? ` ${t('itemsDiffMore', { amount: money(market, diff) })}` : diff < 0n ? ` ${t('itemsDiffLess', { amount: money(market, -diff) })}` : ''}
        </p>
      ) : null}
    </section>
  );
}
