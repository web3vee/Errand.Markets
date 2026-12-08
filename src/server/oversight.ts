import 'server-only';
import { type Finding, internalChecks, INTERNAL_KINDS, providerChecks, PROVIDER_KINDS, recordFindings } from '@/modules/payments/oversight';
import { marketSource } from '@/modules/markets/source';
import { paymentFor, providerContext } from '@/providers/registry';
import { defaultDb } from './context';
import { alert, reportError } from './observability';

/** Local hour + date in a timezone. */
function localParts(now: Date, timeZone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return { hour: Number(p.hour) };
}

/**
 * Sweeper: our own books every run (cheap); against the payment provider once a day, between 02:00 and
 * 02:15 market time, for the previous 24 hours (where the provider can list its payments).
 */
export async function reconcileSweep(now = new Date()) {
  const db = defaultDb();
  let findings = 0;
  const record = async (m: { id: string; code: string }, kinds: string[], found: Finding[]) => {
    const r = await recordFindings(db, m.id, kinds, found, now);
    // One alert when a problem first appears (it stays on the admin Payouts page until it clears).
    for (const f of r.opened) {
      alert('reconciliation.finding', { market: m.code, kind: f.kind, subject: f.subjectKey, detail: JSON.stringify(f.detail).slice(0, 300) },
        { fingerprint: ['reconciliation', m.code, f.kind, f.subjectKey] });
    }
    findings += r.total;
  };
  for (const m of await marketSource().list()) {
    if (!m.id) continue;
    const market = { id: m.id, currency: m.currency.code };
    await record({ id: m.id, code: m.code }, INTERNAL_KINDS, await internalChecks(db, market, now));
    const local = localParts(now, m.timezone);
    if (local.hour !== 2 || now.getUTCMinutes() % 60 > 15) continue;
    let provider;
    try { provider = paymentFor(m, { writeOutbox: async () => 0, sandboxKycLaunchUrl: () => '', sandboxCheckoutUrl: () => '' }); } catch { continue; }
    if (!provider.listSettled) continue;
    const range = { from: new Date(now.getTime() - 24 * 3_600_000), to: now };
    try {
      const settled = await provider.listSettled(providerContext(m, 'en'), range);
      await record({ id: m.id, code: m.code }, PROVIDER_KINDS, await providerChecks(db, market, provider.key, settled, range));
    } catch (e) {
      reportError('reconcile.provider_failed', e, { market: m.code, provider: provider.key });
    }
  }
  return { reconciliationFindings: findings };
}
