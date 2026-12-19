import 'server-only';
import { eq } from 'drizzle-orm';
import { errands } from '../../db/schema';
import { expireDueErrands, runnersForAreas, stopAreas, type acceptErrand, type reviewHeldErrand } from '@/modules/errands/service';
import { autoReleaseDue, confirmRemindersDue, releaseUnpaidAcceptances } from '@/modules/errands/fulfilment';
import { refundHeldOnExpiry } from '@/modules/payments/service';
import { budgetWarningsDue, teamAdminsForErrand } from '@/modules/business/service';
import { notify, type NotificationType } from '@/modules/notifications/service';
import { supportStaffFor } from '@/modules/messaging/support';
import { REHIRE_FIRST_MINUTES, reservationActive } from '@/modules/rehire/domain/rehire';
import { defaultDb, getMarketById } from './context';
import { deliverNotification } from './deliver-notification';
import { enqueue, registerInline } from './jobs';
import { reportError } from './observability';

/** Side effects after state changes: notifications (and later: payments, timers). */
async function send(userIds: string[], marketId: string, type: NotificationType, payload: Record<string, unknown>, coalesceKey?: string,
  channels?: Map<string, { push: boolean; sms: boolean; email: boolean }>) {
  const deliveryIds = await notify(defaultDb(), { userIds, marketId, type, payload, coalesceKey, channels });
  for (const id of deliveryIds) await enqueue('notifications/deliver', { deliveryId: id });
}

async function priceFields(marketId: string, priceMinor: bigint) {
  const m = await getMarketById(marketId);
  return { priceMinor: priceMinor.toString(), currency: m?.currency.code, minorUnit: m?.currency.minorUnit, displaySymbol: m?.currency.displaySymbol, formatLocale: m?.formatLocale, marketSlug: m?.slug };
}
const path = (slug: string | undefined, rest: string) => `/en/${slug ?? ''}${rest}`;

export async function onErrandPublished(errandId: string) {
  await enqueue('errands/published', { errandId });
}

/** Fan-out: tell verified Runners serving the errand's areas (push + in-app, no SMS). */
export async function fanOutPublished(errandId: string) {
  const db = defaultDb();
  const [e] = await db.select().from(errands).where(eq(errands.id, errandId));
  if (!e || e.status !== 'open') return;
  const pf = await priceFields(e.marketId, e.priceMinor);
  const payload = { title: e.title, errandId, ...pf, url: path(pf.marketSlug, `/runner/errands/${errandId}`) };
  // Rehire (17): offered to a saved Runner first: only they hear about it until the hold ends (onOfferEnded).
  if (e.reservedFor && reservationActive(e, new Date())) {
    // No customer name: Runners never see who posted before accepting (Q10), saved or not.
    await send([e.reservedFor], e.marketId, 'rehire_offer', { ...payload, minutes: REHIRE_FIRST_MINUTES });
    return;
  }
  const areas = [...new Set((await stopAreas(db, errandId)).map((a) => a.areaId))];
  const runners = (await runnersForAreas(db, e.marketId, areas, e.customerId)).filter((id) => id !== e.reservedFor);
  await send(runners, e.marketId, 'errand_nearby', payload);
}

/** Rehire (17): the saved Runner's head start ended without them taking it. Tell the customer (unless they chose it), then everyone else. */
export async function onOfferEnded(h: { errandId: string; marketId: string; customerId: string; title: string }, why: 'passed' | 'lapsed' | 'opened') {
  const m = await getMarketById(h.marketId);
  if (why !== 'opened') await send([h.customerId], h.marketId, 'rehire_opened', { title: h.title, errandId: h.errandId, url: path(m?.slug, `/errands/${h.errandId}`) });
  await fanOutPublished(h.errandId);
}

export async function onAccepted(r: Awaited<ReturnType<typeof acceptErrand>>, runnerName: string) {
  const m = await getMarketById(r.marketId);
  await send([r.customerId], r.marketId, 'errand_accepted', { title: r.title, runner: runnerName, errandId: r.errandId, url: path(m?.slug, `/errands/${r.errandId}`) });
  await send(r.otherRunnerIds, r.marketId, 'errand_taken', { title: r.title, errandId: r.errandId, url: path(m?.slug, '/runner/errands') });
  // Reopened after payment: the new Runner can start straight away.
  if (r.prepaid) await onFulfilment('paid', { errandId: r.errandId, marketId: r.marketId, customerId: r.customerId, runnerId: r.runnerId, title: r.title }).catch(() => {});
}

export async function onMessage(m: { recipientId: string; marketId: string; conversationId: string; senderName: string; preview: string }) {
  const market = await getMarketById(m.marketId);
  await send([m.recipientId], m.marketId, 'new_message', {
    sender: m.senderName, preview: m.preview.slice(0, 80), conversationId: m.conversationId, url: path(market?.slug, `/messages/${m.conversationId}`),
  }, `conversation:${m.conversationId}`);
}

/** Support chat: staff replied → the user; the user wrote → whoever is on it, or every support admin of the market. */
export async function onSupportMessage(m: { threadId: string; marketId: string; userId: string; assignedTo: string | null; fromStaff: boolean; senderName: string; preview: string; isNew: boolean }) {
  const market = await getMarketById(m.marketId);
  if (m.fromStaff) {
    await send([m.userId], m.marketId, 'support_reply', { preview: m.preview.slice(0, 80), threadId: m.threadId, url: path(market?.slug, `/support/${m.threadId}`) }, `support:${m.threadId}`);
    return;
  }
  const staff = m.assignedTo ? [m.assignedTo] : await supportStaffFor(defaultDb(), m.marketId);
  await send(staff.filter((id) => id !== m.userId), m.marketId, m.isNew ? 'support_new' : 'support_message', {
    sender: m.senderName, preview: m.preview.slice(0, 80), threadId: m.threadId, url: `/en/admin/support/${m.threadId}`,
  }, `support-staff:${m.threadId}`);
}

export async function onReviewed(r: Awaited<ReturnType<typeof reviewHeldErrand>>, errandId: string) {
  const m = await getMarketById(r.marketId);
  await send([r.customerId], r.marketId, r.decision === 'clear' ? 'errand_review_cleared' : 'errand_review_rejected', { title: r.title, errandId, url: path(m?.slug, `/errands/${errandId}`) });
  if (r.decision === 'clear') await onErrandPublished(errandId);
}

export async function onKycDecision(userId: string, marketId: string, runnerStatus: string) {
  const type: NotificationType | null = runnerStatus === 'approved' ? 'kyc_approved' : runnerStatus === 'rejected' ? 'kyc_rejected' : runnerStatus === 'resubmission_required' ? 'kyc_resubmission' : null;
  if (!type) return;
  const m = await getMarketById(marketId);
  await send([userId], marketId, type, { url: path(m?.slug, '/runner/verify') });
}

// ── Stage 5: fulfilment ──────────────────────────────────────────────────────
type Fulfilment = { errandId: string; marketId: string; customerId: string; runnerId: string | null; title: string };
const errandUrl = async (f: Fulfilment) => path((await getMarketById(f.marketId))?.slug, `/errands/${f.errandId}`);

/** Business accounts (18): a team admin confirmed or cancelled someone else's team errand; tell the poster. */
export async function onTeamAdminActed(action: 'confirmed' | 'cancelled', f: Fulfilment, adminName: string) {
  const team = await teamAdminsForErrand(defaultDb(), f.errandId);
  await send([f.customerId], f.marketId, 'team_errand_handled', { title: f.title, errandId: f.errandId, url: await errandUrl(f), action, name: adminName, business: team?.name ?? '' });
}

/** Each step tells the other party (and only them) what happened. */
export async function onFulfilment(step: 'paid' | 'started' | 'completed' | 'confirmed' | 'cancelled' | 'withdrew' | 'withdrew_paid', f: Fulfilment, names: { runner?: string; customer?: string } = {}) {
  const url = await errandUrl(f);
  const base = { title: f.title, errandId: f.errandId, url, runner: names.runner ?? '', customer: names.customer ?? '' };
  if (step === 'paid' && f.runnerId) await send([f.runnerId], f.marketId, 'errand_paid', base);
  if (step === 'started') await send([f.customerId], f.marketId, 'errand_started', base);
  if (step === 'completed') {
    // Business accounts (18): the team's admins can confirm it too, so they hear about it.
    const team = await teamAdminsForErrand(defaultDb(), f.errandId);
    await send([f.customerId, ...(team?.adminIds.filter((id) => id !== f.customerId) ?? [])], f.marketId, 'errand_completed', base);
  }
  if (step === 'confirmed' && f.runnerId) await send([f.runnerId], f.marketId, 'errand_confirmed', base);
  if (step === 'confirmed') await runReferrals([f.errandId]);
  if (step === 'cancelled' && f.runnerId) await send([f.runnerId], f.marketId, 'errand_cancelled', base);
  if (step === 'withdrew' || step === 'withdrew_paid') {
    await send([f.customerId], f.marketId, step === 'withdrew_paid' ? 'runner_withdrew_paid' : 'runner_withdrew', base);
    await onErrandPublished(f.errandId); // tell other Runners it's open again
  }
}

/**
 * Referrals (25): reward invites for confirmed errands and tell each person. `errandIds` null: the
 * sweep's catch-up (auto-confirmed and dispute-released errands, and anything missed).
 */
export async function runReferrals(errandIds: string[] | null, now = new Date()) {
  const { referralsDue, settleReferrals } = await import('@/modules/growth/referrals');
  const db = defaultDb();
  let n = 0;
  try {
    for (const id of errandIds ?? await referralsDue(db)) {
      for (const r of await settleReferrals(db, id, now)) {
        n++;
        const m = await getMarketById(r.marketId);
        const amount = m ? (await import('@/lib/money')).formatMoney(r.amountMinor, m.currency, m.formatLocale) : '';
        await send([r.userId], r.marketId, 'referral_reward', { amount, reason: r.reason, kind: r.kind, url: path(m?.slug, r.kind === 'bonus' ? '/runner/earnings' : '/account/invite') });
      }
    }
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'referrals.failed', error: String(e) }));
  }
  return n;
}

/** Receipts (27): one notification per payment and per refund, in-app and by email (push for refunds). */
export async function runReceipts(now = new Date()) {
  const { receiptsDue } = await import('@/modules/payments/receipts');
  const { formatMoney } = await import('@/lib/money');
  let due: Awaited<ReturnType<typeof receiptsDue>> = [];
  try {
    due = await receiptsDue(defaultDb(), now);
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'receipts.failed', error: String(e) }));
  }
  for (const r of due) {
    const m = await getMarketById(r.marketId);
    await send([r.customerId], r.marketId, r.kind === 'payment' ? 'payment_receipt' : 'refund_receipt', {
      title: r.title, number: r.number, purpose: r.purpose, amount: m ? formatMoney(r.amountMinor, m.currency, m.formatLocale) : '',
      errandId: r.errandId, url: path(m?.slug, `/errands/${r.errandId}/receipt`),
    });
  }
  return due.length;
}

/** Top-ups (Q17/Q18): requested → customer; declined / paid → Runner. */
export async function onTopup(step: 'requested' | 'declined' | 'paid', f: { errandId: string; marketId: string; customerId?: string; runnerId: string | null; title: string; amountMinor?: bigint }) {
  const m = await getMarketById(f.marketId);
  const url = path(m?.slug, `/errands/${f.errandId}`);
  const amount = f.amountMinor !== undefined && m ? (await import('@/lib/money')).formatMoney(f.amountMinor, m.currency, m.formatLocale) : '';
  if (step === 'requested' && f.customerId) await send([f.customerId], f.marketId, 'topup_requested', { title: f.title, errandId: f.errandId, amount, url });
  if (step === 'declined' && f.runnerId) await send([f.runnerId], f.marketId, 'topup_declined', { title: f.title, errandId: f.errandId, url });
  if (step === 'paid' && f.runnerId) await send([f.runnerId], f.marketId, 'topup_paid', { title: f.title, errandId: f.errandId, amount, url });
}

/** A tip was paid (20): tell the Runner, and pay it out now where payouts are automated (NG). */
export async function onTip(f: { errandId: string; marketId: string; runnerId: string; title: string; amountMinor: bigint }) {
  const m = await getMarketById(f.marketId);
  const amount = m ? (await import('@/lib/money')).formatMoney(f.amountMinor, m.currency, m.formatLocale) : '';
  await send([f.runnerId], f.marketId, 'tip_received', { title: f.title, errandId: f.errandId, amount, url: path(m?.slug, `/runner/earnings`) });
  const { payRunnerIfAutomated } = await import('./payouts');
  await payRunnerIfAutomated(f.runnerId, f.marketId);
}

/** Business invoicing (22): an invoice was paid online; the business's admins are told. */
export async function onInvoicePaid(i: { invoiceId: string; businessId: string; marketId: string; number: string; amountMinor: bigint }) {
  const m = await getMarketById(i.marketId);
  const { businessAdmins } = await import('@/modules/business/invoicing');
  const admins = await businessAdmins(defaultDb(), i.businessId);
  const amount = m ? (await import('@/lib/money')).formatMoney(i.amountMinor, m.currency, m.formatLocale) : '';
  await send(admins.ids, i.marketId, 'business_invoice_paid', { business: admins.name, number: i.number, amount,
    url: path(m?.slug, `/account/business/${i.businessId}/invoices/${i.invoiceId}`) });
}

/** Money paid online for an invoice that wasn't owed is back (22): tell whoever paid it. */
export async function onInvoicePaymentRefunded(r: { invoiceId: string; businessId: string; marketId: string; number: string; amountMinor: bigint; payerId: string }) {
  const m = await getMarketById(r.marketId);
  const amount = m ? (await import('@/lib/money')).formatMoney(r.amountMinor, m.currency, m.formatLocale) : '';
  await send([r.payerId], r.marketId, 'business_invoice_refunded', { number: r.number, amount,
    url: path(m?.slug, `/account/business/${r.businessId}/invoices/${r.invoiceId}`) });
}

export async function onDispute(f: Fulfilment & { raisedRole: 'customer' | 'runner' }) {
  const other = f.raisedRole === 'customer' ? f.runnerId : f.customerId;
  if (other) await send([other], f.marketId, 'errand_disputed', { title: f.title, errandId: f.errandId, url: await errandUrl(f) });
}

export async function onDisputeResolved(f: Fulfilment & { outcome: string }) {
  await send([f.customerId, ...(f.runnerId ? [f.runnerId] : [])], f.marketId, 'dispute_resolved', { title: f.title, errandId: f.errandId, outcome: f.outcome, url: await errandUrl(f) });
}

export async function onRated(f: Fulfilment & { rateeId: string }) {
  await send([f.rateeId], f.marketId, 'rating_received', { title: f.title, errandId: f.errandId, url: await errandUrl(f) });
}

/** Cron (Inngest every 5 min; Vercel Cron backstop). */
export async function sweep(now = new Date()) {
  const db = defaultDb();
  const expired = await expireDueErrands(db, now);
  for (const e of expired) {
    const m = await getMarketById(e.marketId);
    await send([e.customerId], e.marketId, 'errand_expired', { title: e.title, errandId: e.id, url: path(m?.slug, `/errands/${e.id}`) });
  }
  // Expired while still holding money (reopened after a paid back-out): refund it.
  const { retryRefunds, sendRefunds } = await import('./payments');
  await sendRefunds(await refundHeldOnExpiry(db, expired.map((e) => e.id)));
  // Accepted but not paid in time: release the Runner (Q15, 30 min).
  for (const f of await releaseUnpaidAcceptances(db, now)) {
    const url = await errandUrl(f);
    await send([f.customerId], f.marketId, 'funding_timeout_customer', { title: f.title, errandId: f.errandId, url });
    if (f.runnerId) await send([f.runnerId], f.marketId, 'funding_timeout_runner', { title: f.title, errandId: f.errandId, url: path((await getMarketById(f.marketId))?.slug, '/runner/jobs') });
    await onErrandPublished(f.errandId);
  }
  const released = await autoReleaseDue(db, now);
  const { payRunnerIfAutomated, payoutSweep } = await import('./payouts');
  for (const f of released) {
    await sendRefunds(f.refundIds);
    await payRunnerIfAutomated(f.runnerId, f.marketId);
    await send([f.customerId, ...(f.runnerId ? [f.runnerId] : [])], f.marketId, 'errand_auto_confirmed', { title: f.title, errandId: f.errandId, url: await errandUrl(f) });
  }
  const reminders = await confirmRemindersDue(db, now);
  for (const f of reminders) {
    const m = await getMarketById(f.marketId);
    // Formatted in the customer's own language when the notification is rendered.
    const when = f.autoReleaseAt && m ? { whenAt: f.autoReleaseAt.toISOString(), timeZone: m.timezone, formatLocale: m.formatLocale } : { when: '' };
    await send([f.customerId], f.marketId, 'confirm_reminder', { title: f.title, errandId: f.errandId, ...when, url: await errandUrl(f) });
  }
  // Safety (docs/architecture/15): "Are you OK?" check-ins, then alerts for unanswered ones; old location points go.
  const { checkInsDue, purgeOldLocations } = await import('@/modules/safety/service');
  const { onCheckIns } = await import('./safety');
  const checkIns = await checkInsDue(db, now);
  await onCheckIns(checkIns);
  const locationsPurged = await purgeOldLocations(db, now);
  // Rehire (17): saved Runners' head starts that ran out: tell the customer and the other Runners.
  const { lapsedOffers } = await import('@/modules/rehire/service');
  const lapsed = await lapsedOffers(db, now);
  for (const h of lapsed) await onOfferEnded(h, 'lapsed');
  // Price guidance (29): errands nobody has taken yet: suggest a price to raise them to (once each).
  const nudges = await runPriceNudges(now);
  // Scheduled errands (19): remind posters an hour ahead, then post (or skip) what's due.
  const scheduled = await runSchedules(now);
  const held = await runNotificationHolds(now);
  const invoicing = await runInvoicing(now);
  const healthAlerts = await runHealthAlerts(now);
  const staffAlerts = await runStaffAlertChecks(now);
  const referralRewards = await runReferrals(null);
  const receipts = await runReceipts(now);
  const refundsRetried = await retryRefunds();
  const { retryInvoiceRefunds } = await import('./payments');
  const invoiceRefundsSent = await retryInvoiceRefunds().catch((e) => { reportError('invoice_refunds.failed', e); return -1; });
  const payoutsDone = await payoutSweep(now);
  const { reconcileSweep } = await import('./oversight');
  const recon = await reconcileSweep(now).catch((e) => { reportError('reconcile.failed', e); return { reconciliationFindings: -1 }; });
  const { eraseDeletedIdentities, removeDueMedia } = await import('./account-deletion');
  const identitiesErased = await eraseDeletedIdentities();
  const mediaRemoved = await removeDueMedia(now);
  return { expired: expired.length, autoConfirmed: released.length, reminders: reminders.length, checkInPrompts: checkIns.prompts.length, checkInAlerts: checkIns.alerts.length, locationsPurged, offersLapsed: lapsed.length, priceNudges: nudges, ...scheduled, ...held, ...invoicing, healthAlerts, staffAlerts, referralRewards, receipts, refundsRetried, invoiceRefundsSent, ...payoutsDone, ...recon, identitiesErased, mediaRemoved };
}

/** Price guidance (29): tell customers whose errand nobody has taken what price usually gets one like it taken. */
async function runPriceNudges(now: Date) {
  const { priceNudgesDue } = await import('@/modules/pricing/guide');
  const { formatMoney } = await import('@/lib/money');
  const due = await priceNudgesDue(defaultDb(), now).catch((e) => { reportError('price_nudges.failed', e); return []; });
  for (const n of due) {
    const m = await getMarketById(n.marketId);
    await send([n.customerId], n.marketId, 'price_nudge', {
      title: n.title, errandId: n.errandId, amount: m ? formatMoney(n.suggestMinor, m.currency, m.formatLocale, { trimZeroFraction: true }) : '',
      url: path(m?.slug, `/errands/${n.errandId}#price-row`),
    });
  }
  return due.length;
}

/**
 * Notification settings (21): send what quiet hours held back now that they're over, and the daily
 * summary of new errands to Runners who chose it.
 */
async function runNotificationHolds(now: Date) {
  const db = defaultDb();
  const { digestsDue, releaseHeld } = await import('@/modules/notifications/service');
  const released = await releaseHeld(db, now);
  for (const id of released) await enqueue('notifications/deliver', { deliveryId: id });
  const digests = await digestsDue(db, now);
  for (const d of digests) {
    const m = await getMarketById(d.marketId);
    await send([d.userId], d.marketId, 'jobs_digest', { count: d.count, url: path(m?.slug, '/runner/errands') });
  }
  return { notificationsReleased: released.length, digestsSent: digests.length };
}

/**
 * Marketplace health (16, Q33): once a day per market, tell its ops admins what the last 7 days show
 * (one notification, the findings listed). The page has the detail.
 */
/**
 * Staff alerts (32): check each market for problems staff should act on and tell them once when one
 * starts, every few hours while nobody has picked it up, and when it's resolved. The setup check (24)
 * runs once a day per market.
 */
async function runStaffAlertChecks(now: Date) {
  try {
    const db = defaultDb();
    const { runStaffAlerts, setupChecksDue } = await import('@/modules/alerts/service');
    const { setupFinding, ALERT_KINDS } = await import('@/modules/alerts/domain/alerts');
    const setup = new Map<string, ReturnType<typeof setupFinding>>();
    const due = await setupChecksDue(db, now);
    if (due.length) {
      const { providerReport } = await import('./provider-check');
      const report = await providerReport(due.map((d) => d.code), { platform: true }).catch((e) => { reportError('staff_alerts.setup_failed', e); return null; });
      if (report) {
        const platform = report.platform.flatMap((g) => g.results);
        for (const d of due) {
          const mr = report.markets.find((r) => r.code === d.code);
          if (mr) setup.set(d.id, setupFinding([...platform, ...mr.groups.flatMap((g) => g.results)]));
        }
      }
    }
    const notices = await runStaffAlerts(db, now, { setup });
    for (const n of notices) {
      const m = await getMarketById(n.marketId);
      const type: NotificationType = n.event === 'resolved' ? 'staff_alert_resolved' : ALERT_KINDS[n.kind].urgent ? 'staff_alert_urgent' : 'staff_alert';
      const waited = n.oldestAt ? Math.max(1, Math.round((now.getTime() - n.oldestAt.getTime()) / 60_000)) : 0;
      await send(n.recipients.map((r) => r.userId), n.marketId, type,
        { kind: n.kind, market: m?.code ?? '', count: n.count, waited, reminder: n.event === 'reminder' ? 'yes' : 'no', alertId: n.alertId, url: `/en/admin/alerts?market=${m?.slug ?? ''}` },
        undefined, new Map(n.recipients.map((r) => [r.userId, r.channels])));
    }
    return notices.length;
  } catch (e) {
    reportError('staff_alerts.failed', e);
    return -1;
  }
}

async function runHealthAlerts(now: Date) {
  const { healthAlertsDue } = await import('@/modules/insights/alerts');
  const due = await healthAlertsDue(defaultDb(), now).catch((e) => { console.error(JSON.stringify({ level: 'error', msg: 'health_alerts.failed', error: String(e) })); return []; });
  for (const d of due) {
    const m = await getMarketById(d.marketId);
    const pct = (r: number) => Math.round(r * 100);
    const findings = d.alerts.map((a) => a.kind === 'low_fill' ? { kind: a.kind, rate: pct(a.fillRate), posted: a.posted }
      : a.kind === 'fill_drop' ? { kind: a.kind, rate: pct(a.fillRate), previous: pct(a.previousRate) }
      : a.kind === 'areas' ? { kind: a.kind, areas: a.areaIds.map((id) => d.areaNames.get(id)?.en ?? '').filter(Boolean).join(', ') }
      : { kind: a.kind, count: a.count });
    await send(d.opsIds, d.marketId, 'health_alert', { market: m?.code ?? '', count: d.alerts.length, kinds: d.alerts.map((a) => a.kind).join(','), findings, url: `/en/admin/health?market=${m?.slug ?? ''}&days=7` });
  }
  return due.length;
}

/** Business invoicing (22): issue last month's invoices on the 1st, and tell admins when one is overdue. */
async function runInvoicing(now: Date) {
  const db = defaultDb();
  const { businessAdmins, invoicesDueSoon, issueInvoices, newlyOverdue } = await import('@/modules/business/invoicing');
  const { formatMoney } = await import('@/lib/money');
  const tell = async (i: { invoiceId: string; businessId: string; marketId: string; number: string; amountMinor: bigint }, type: NotificationType, extra: Record<string, unknown> = {}) => {
    const m = await getMarketById(i.marketId);
    const admins = await businessAdmins(db, i.businessId);
    await send(admins.ids, i.marketId, type, { business: admins.name, number: i.number, amount: m ? formatMoney(i.amountMinor, m.currency, m.formatLocale) : '', ...extra,
      url: path(m?.slug, `/account/business/${i.businessId}/invoices/${i.invoiceId}`) });
  };
  const issued = await issueInvoices(db, now);
  for (const i of issued) await tell(i, 'business_invoice_issued', { due: i.dueAt.toISOString().slice(0, 10) });
  const overdue = await newlyOverdue(db, now);
  for (const i of overdue) await tell(i, 'business_invoice_overdue');
  // A reminder a few days before it's due (27).
  const soon = await invoicesDueSoon(db, now);
  for (const i of soon) {
    const m = await getMarketById(i.marketId);
    await tell(i, 'business_invoice_due_soon', m ? { whenAt: i.dueAt.toISOString(), timeZone: m.timezone, formatLocale: m.formatLocale } : { when: '' });
  }
  // Business accounts (18): the team's errands have used most of this month's budget.
  const warnings = await budgetWarningsDue(db, now);
  for (const w of warnings) {
    const m = await getMarketById(w.marketId);
    const fmt = (v: bigint) => (m ? formatMoney(v, m.currency, m.formatLocale) : '');
    await send(w.adminIds, w.marketId, 'business_budget_warning', { business: w.name, spent: fmt(w.spentMinor), budget: fmt(w.budgetMinor), left: fmt(w.budgetMinor > w.spentMinor ? w.budgetMinor - w.spentMinor : 0n),
      url: path(m?.slug, `/account/business/${w.businessId}`) });
  }
  return { invoicesIssued: issued.length, invoicesOverdue: overdue.length, invoicesDueSoon: soon.length, budgetWarnings: warnings.length };
}

registerInline('notifications/deliver', ({ deliveryId }) => deliverNotification(deliveryId));
registerInline('errands/published', ({ errandId }) => fanOutPublished(errandId));

/** Business accounts (18): someone with an account was invited to a team. In-app and push only. */
export async function onBusinessInvite(r: { inviteeId: string; marketId: string; businessName: string; invitedBy: string }) {
  const m = await getMarketById(r.marketId);
  await send([r.inviteeId], r.marketId, 'business_invite', { business: r.businessName, name: r.invitedBy, url: path(m?.slug, '/account/business') });
}

/** Business accounts (18): tell whoever sent the invitation that it was accepted. */
export async function onBusinessJoined(r: { businessId: string; invitedBy: string; marketId: string; businessName: string; memberName: string }) {
  const m = await getMarketById(r.marketId);
  await send([r.invitedBy], r.marketId, 'business_joined', { business: r.businessName, name: r.memberName, url: path(m?.slug, `/account/business/${r.businessId}`) });
}

/**
 * Scheduled errands (docs/architecture/19). Reminders go out an hour before a run; due runs are claimed
 * (the schedule moves on first), then each is posted as an ordinary errand. The poster hears either way.
 */
export async function runSchedules(now = new Date()) {
  const db = defaultDb();
  const { claimDueRuns, postRun, remindersDue } = await import('@/modules/schedules/service');
  for (const r of await remindersDue(db, now)) {
    const m = await getMarketById(r.marketId);
    await send([r.customerId], r.marketId, 'schedule_reminder', {
      title: r.title, whenAt: r.dueAt.toISOString(), timeZone: m?.timezone, formatLocale: m?.formatLocale, url: path(m?.slug, '/errands/scheduled'),
    });
  }
  let posted = 0, skipped = 0;
  for (const run of await claimDueRuns(db, now)) {
    const s = run.schedule;
    const m = await getMarketById(s.marketId);
    if (run.decision === 'missed') {
      skipped++;
      await send([s.customerId], s.marketId, 'schedule_skipped', { title: s.title, reason: 'missed', url: path(m?.slug, '/errands/scheduled') });
      continue;
    }
    const r = await postRun(db, run, now).catch((e) => {
      reportError('schedules.post_failed', e, { market: m?.code ?? null, scheduleId: s.id });
      return { ok: false as const, reason: 'error', ended: false };
    });
    if (r.ok) {
      posted++;
      if (r.outcome.status === 'open') await onErrandPublished(r.outcome.errandId);
      await send([s.customerId], s.marketId, 'schedule_posted', { title: s.title, errandId: r.outcome.errandId, url: path(m?.slug, `/errands/${r.outcome.errandId}`) });
    } else {
      skipped++;
      await send([s.customerId], s.marketId, 'schedule_skipped', { title: s.title, reason: r.reason, url: path(m?.slug, '/errands/scheduled') });
    }
  }
  return { schedulesPosted: posted, schedulesSkipped: skipped };
}
