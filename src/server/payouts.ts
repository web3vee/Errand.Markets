import 'server-only';
import { eq } from 'drizzle-orm';
import { payoutAccounts, payouts } from '../../db/schema';
import { notify } from '@/modules/notifications/service';
import { batchDue, createDraftBatch, payRunnerNow, runnersOwed } from '@/modules/payments/payouts';
import { marketSource, type MarketRecord } from '@/modules/markets/source';
import { formatMoney } from '@/lib/money';
import { payoutFor, providerContext } from '@/providers/registry';
import { defaultDb, getMarketById } from './context';
import { enqueue } from './jobs';

type Market = MarketRecord & { id: string };

/** Pay a Runner straight away where payouts are automated (NG). Batch markets (VC) wait for the next batch. */
export async function payRunnerIfAutomated(runnerId: string | null, marketId: string) {
  if (!runnerId) return null;
  const market = await getMarketById(marketId);
  if (!market?.id) return null;
  const provider = payoutFor(market);
  if (provider.mode !== 'automated') return null;
  try {
    const r = await payRunnerNow(defaultDb(), runnerId, { id: market.id, currency: market.currency.code }, provider, providerContext(market, market.uiLanguages[0] ?? 'en'));
    if (r && (r.status === 'paid' || r.status === 'failed')) await notifyPayout(r.id, runnerId, market, r.status);
    return r;
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'payout.failed_to_start', runnerId, market: market.code, error: String(e) }));
    return null;
  }
}

export async function notifyPayout(payoutId: string, runnerId: string, market: Market | MarketRecord, outcome: 'paid' | 'failed' | 'reversed') {
  const db = defaultDb();
  const [row] = await db.select({ amountMinor: payouts.amountMinor, last4: payoutAccounts.accountNumberLast4 }).from(payouts)
    .innerJoin(payoutAccounts, eq(payoutAccounts.id, payouts.payoutAccountId)).where(eq(payouts.id, payoutId));
  if (!row || !market.id) return;
  const amount = formatMoney(row.amountMinor, market.currency, market.formatLocale);
  const ids = await notify(db, { userIds: [runnerId], marketId: market.id, type: outcome === 'paid' ? 'payout_paid' : 'payout_failed',
    payload: { amount, last4: row.last4, url: `/en/${market.slug}/runner/earnings` } });
  for (const id of ids) await enqueue('notifications/deliver', { deliveryId: id });
}

/** Sweeper: retry automated payouts that are owed; build scheduled bank batches. */
export async function payoutSweep(now = new Date()) {
  const db = defaultDb();
  let paid = 0, batches = 0;
  for (const m of await marketSource().list()) {
    if (!m.id) continue;
    const provider = payoutFor(m);
    if (provider.mode === 'automated') {
      for (const runnerId of await runnersOwed(db, m.id)) if (await payRunnerIfAutomated(runnerId, m.id)) paid++;
    } else if (await batchDue(db, { id: m.id, timezone: m.timezone, payoutBatchSchedule: m.payoutBatchSchedule }, now)) {
      if (await createDraftBatch(db, { id: m.id, currency: m.currency.code }, null)) batches++;
    }
  }
  return { payoutsStarted: paid, batchesCreated: batches };
}

export async function hasPayoutAccount(userId: string) {
  const [a] = await defaultDb().select({ id: payoutAccounts.id }).from(payoutAccounts).where(eq(payoutAccounts.userId, userId)).limit(1);
  return !!a;
}
