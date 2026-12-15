import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { errands, offers, paymentIntents, refunds, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand, editPrice, expireDueErrands, type CreateErrandInput } from '@/modules/errands/service';
import { cancelByCustomer, releaseUnpaidAcceptances, startErrand, withdrawByRunner } from '@/modules/errands/fulfilment';
import { balanceOf, trialBalance } from '@/modules/payments/ledger';
import { beginFunding, executeRefund, refundHeldOnExpiry } from '@/modules/payments/service';
import { SandboxPayments } from '@/providers/payments/sandbox';
import type { ProviderContext } from '@/providers/types';
import { fund } from './pay-helpers';
import { db, makeUser, market } from './helpers';

type Code = 'NG' | 'VC';
const sandbox = new SandboxPayments({ secret: 's', checkoutUrl: (i) => `/x?i=${i}` });
afterAll(() => {});
export const ctxFor = async (code: Code): Promise<ProviderContext> => {
  const m = await market(code);
  return { market: { id: m.id, code, currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
};
export async function runner(code: Code, name = 'Rita') {
  const u = await makeUser(code, name);
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [a!.id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
export async function accepted(code: Code, over: Partial<CreateErrandInput> = {}) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  const customer = await makeUser(code, 'Cora');
  const r = await runner(code);
  const { errandId } = await createErrand(db(), {
    customerId: customer.id, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'Box', priceMinor: 10000n, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: a!.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
    ...over,
  });
  await acceptErrand(db(), r.id, errandId, over.priceMinor ?? 10000n);
  return { customer, runner: r, errandId, marketId: m.id, currency: m.currencyCode };
}
export const escrow = (e: { errandId: string; marketId: string; currency: string }) =>
  balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'customer_escrow', owner: { type: 'errand', id: e.errandId } });
export const books = async (e: { marketId: string; currency: string }) => expect(await trialBalance(db(), e.marketId, e.currency)).toBe(0n);
export const statusOf = async (id: string) => (await db().select({ s: errands.status }).from(errands).where(eq(errands.id, id)))[0]!.s;
export async function sendAll(code: Code, errandId: string) {
  for (const r of await db().select().from(refunds).where(and(eq(refunds.errandId, errandId), eq(refunds.status, 'requested')))) await executeRefund(db(), r.id, sandbox, await ctxFor(code));
}

describe('funding timeout (30 minutes)', () => {
  it('releases the Runner and expires the checkout; a payment arriving later is refunded', async () => {
    const e = await accepted('NG');
    const { intent } = await beginFunding(db(), { customerId: e.customer.id, errandId: e.errandId, provider: 'sandbox-pay' });
    const [row] = await db().select().from(errands).where(eq(errands.id, e.errandId));
    expect((await releaseUnpaidAcceptances(db(), new Date(row!.acceptedAt!.getTime() + 29 * 60_000))).some((x) => x.errandId === e.errandId)).toBe(false);
    expect((await releaseUnpaidAcceptances(db(), new Date(row!.acceptedAt!.getTime() + 31 * 60_000))).some((x) => x.errandId === e.errandId)).toBe(true);
    const [after] = await db().select().from(errands).where(eq(errands.id, e.errandId));
    expect([after!.status, after!.runnerId]).toEqual(['open', null]);
    expect((await db().select().from(offers).where(eq(offers.errandId, e.errandId)))[0]!.status).toBe('expired');
    expect((await db().select().from(paymentIntents).where(eq(paymentIntents.id, intent.id)))[0]!.status).toBe('expired');
  });
  it('a paid errand is never released', async () => {
    const e = await accepted('VC');
    await fund(e.customer.id, e.errandId);
    expect((await releaseUnpaidAcceptances(db(), new Date(Date.now() + 3_600_000))).some((x) => x.errandId === e.errandId)).toBe(false);
    expect(await statusOf(e.errandId)).toBe('funded');
  });
});

describe('Runner backs out after payment (Q6)', () => {
  it('reopens with the money held and a strike; the next Runner starts straight away; price is locked', async () => {
    const e = await accepted('NG');
    await fund(e.customer.id, e.errandId);
    const w = await withdrawByRunner(db(), e.runner.id, e.errandId);
    expect(w.afterPayment).toBe(true);
    expect(await statusOf(e.errandId)).toBe('open');
    expect(await escrow(e)).toBe(10500n);
    expect((await db().select().from(runnerProfiles).where(eq(runnerProfiles.userId, e.runner.id)))[0]!.strikes).toBe(1);
    const [row] = await db().select().from(errands).where(eq(errands.id, e.errandId));
    await expect(editPrice(db(), e.customer.id, e.errandId, 20000n, row!.version)).rejects.toMatchObject({ code: 'price_locked' });
    const next = await runner('NG', 'Next');
    const acc = await acceptErrand(db(), next.id, e.errandId, 10000n);
    expect(acc.prepaid).toBe(true);
    expect(await statusOf(e.errandId)).toBe('funded');
    await startErrand(db(), next.id, e.errandId);
    await books(e);
  });
  it('the customer can cancel the reopened errand for a full refund', async () => {
    const e = await accepted('VC');
    await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    await withdrawByRunner(db(), e.runner.id, e.errandId);
    const c = await cancelByCustomer(db(), e.customer.id, e.errandId, null);
    expect(c.refundIds).toHaveLength(1);
    await sendAll('VC', e.errandId);
    expect(await statusOf(e.errandId)).toBe('refunded');
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });
  it('a reopened paid errand that expires is refunded', async () => {
    const e = await accepted('NG');
    await fund(e.customer.id, e.errandId);
    await withdrawByRunner(db(), e.runner.id, e.errandId);
    const [row] = await db().select().from(errands).where(eq(errands.id, e.errandId));
    const expired = await expireDueErrands(db(), new Date(row!.expiresAt!.getTime() + 1000));
    expect(expired.some((x) => x.id === e.errandId)).toBe(true);
    const ids = await refundHeldOnExpiry(db(), [e.errandId]);
    expect(ids).toHaveLength(1);
    await sendAll('NG', e.errandId);
    expect(await statusOf(e.errandId)).toBe('refunded');
    await books(e);
  });
  it("a started shopping errand can't be abandoned this way", async () => {
    const e = await accepted('NG', { categoryKey: 'shopping', requiresPurchase: true, items: [{ name: 'Rice', qty: 1, estUnitPriceMinor: 1000n }] });
    await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    await expect(withdrawByRunner(db(), e.runner.id, e.errandId)).rejects.toMatchObject({ code: 'withdraw_after_purchase' });
  });
});

describe('item top-ups (Q17/Q18)', () => {
  const shopping = { categoryKey: 'shopping', requiresPurchase: true, items: [{ name: 'Rice', qty: 2, estUnitPriceMinor: 2000n }] } as const;
  async function payTopup(customerId: string, topupId: string) {
    const { beginTopupFunding, applyPaymentSucceeded } = await import('@/modules/payments/service');
    const { asSystem } = await import('../../db/client');
    const { intent } = await beginTopupFunding(db(), { customerId, topupId, provider: 'sandbox-pay' });
    return asSystem(db(), 't', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: `p-${intent.id}`, amount: { amountMinor: intent.amountMinor, currency: intent.currency } }));
  }
  it('Runner asks → customer pays → Runner reimbursed up to estimate + top-up; books balance', async () => {
    const { requestTopup } = await import('@/modules/payments/service');
    const { completeErrand, confirmErrand } = await import('@/modules/errands/fulfilment');
    const e = await accepted('NG', { ...shopping, items: [...shopping.items] });
    await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    await expect(requestTopup(db(), e.customer.id, e.errandId, { amountMinor: 500n, note: null })).rejects.toMatchObject({ code: 'not_found' });
    const t = await requestTopup(db(), e.runner.id, e.errandId, { amountMinor: 1500n, note: 'Prices went up' });
    await expect(requestTopup(db(), e.runner.id, e.errandId, { amountMinor: 100n, note: null })).rejects.toMatchObject({ code: 'topup_pending' });
    const r = await payTopup(e.customer.id, t.topupId);
    expect(r.topup?.amountMinor).toBe(1500n);
    expect(await escrow(e)).toBe(10500n + 4000n + 1500n);
    const { storeImage } = await import('@/modules/media/service');
    const { LocalObjectStore } = await import('@/providers/storage/local');
    const sharp = (await import('sharp')).default;
    const store = new LocalObjectStore(`/tmp/claude-0/em-test-m3-${process.pid}`);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
    const img = async (kind: 'proof' | 'receipt') => (await storeImage(db(), store, { ownerId: e.runner.id, marketId: e.marketId, marketCode: 'NG', kind, bytes: new Uint8Array(png) })).id;
    await completeErrand(db(), e.runner.id, e.errandId, { proofMediaIds: [await img('proof')], receiptMediaIds: [await img('receipt')], itemActualMinor: 5200n });
    const c = await confirmErrand(db(), e.customer.id, e.errandId);
    const payable = await balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'runner_payable', owner: { type: 'user', id: e.runner.id } });
    expect(payable).toBe(10000n + 5200n);
    expect(c.refundIds).toHaveLength(1); // 5,500 held for items − 5,200 spent = 300 back
    await sendAll('NG', e.errandId);
    expect((await db().select().from(refunds).where(eq(refunds.errandId, e.errandId)))[0]!.amountMinor).toBe(300n);
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });
  it('declined: nothing is charged; the Runner can ask again', async () => {
    const { requestTopup, declineTopup } = await import('@/modules/payments/service');
    const e = await accepted('VC', { ...shopping, items: [...shopping.items] });
    await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    const t = await requestTopup(db(), e.runner.id, e.errandId, { amountMinor: 700n, note: null });
    await expect(declineTopup(db(), e.runner.id, t.topupId)).rejects.toMatchObject({ code: 'not_found' });
    await declineTopup(db(), e.customer.id, t.topupId);
    expect(await escrow(e)).toBe(10500n + 4000n);
    await requestTopup(db(), e.runner.id, e.errandId, { amountMinor: 300n, note: 'Just the rice' });
  });
  it('a top-up paid after the errand moved on is refunded', async () => {
    const { requestTopup, beginTopupFunding, applyPaymentSucceeded } = await import('@/modules/payments/service');
    const { raiseDispute } = await import('@/modules/errands/fulfilment');
    const { asSystem } = await import('../../db/client');
    const e = await accepted('NG', { ...shopping, items: [...shopping.items] });
    await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    const t = await requestTopup(db(), e.runner.id, e.errandId, { amountMinor: 900n, note: null });
    const { intent } = await beginTopupFunding(db(), { customerId: e.customer.id, topupId: t.topupId, provider: 'sandbox-pay' });
    await raiseDispute(db(), e.customer.id, e.errandId, { reasonCode: 'other', details: null }); // closes the request
    const r = await asSystem(db(), 't', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: 'late', amount: { amountMinor: 900n, currency: intent.currency } }));
    expect(r.refundIds).toHaveLength(1);
    await sendAll('NG', e.errandId);
    expect(await escrow(e)).toBe(10500n + 4000n); // only the original payment is still held
    await books(e);
  });
  it('only shopping errands in progress can ask', async () => {
    const { requestTopup } = await import('@/modules/payments/service');
    const e = await accepted('NG');
    await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    await expect(requestTopup(db(), e.runner.id, e.errandId, { amountMinor: 100n, note: null })).rejects.toMatchObject({ code: 'wrong_status' });
  });
});

describe('chargebacks', () => {
  async function chargeback(intentRef: string, amountMinor: bigint, currency: string) {
    const { openChargeback } = await import('@/modules/payments/oversight');
    const { asSystem } = await import('../../db/client');
    const ref = `cb-${Math.random().toString(36).slice(2)}`;
    return asSystem(db(), 't', (tx) => openChargeback(tx, { chargebackRef: ref, paymentRef: intentRef, amount: { amountMinor, currency } }));
  }
  it('freezes an unfinished errand; lost → taken from what the errand holds, errand refunded, books balance', async () => {
    const { resolveChargeback } = await import('@/modules/payments/oversight');
    const { makeAdmin } = await import('./helpers');
    const e = await accepted('NG');
    const { intent } = await fund(e.customer.id, e.errandId);
    const cb = await chargeback(`sandbox-${intent.id}`, 10500n, e.currency);
    expect(cb).toBeTruthy();
    expect(await statusOf(e.errandId)).toBe('disputed');
    const vcFin = await makeAdmin('VC', ['finance']);
    await expect(resolveChargeback(db(), { adminId: vcFin.id, scope: [(await market('VC')).id], chargebackId: cb!.chargebackId, outcome: 'lost', againstRunner: false, note: null }))
      .rejects.toMatchObject({ code: 'out_of_scope' });
    const fin = await makeAdmin('NG', ['finance']);
    await resolveChargeback(db(), { adminId: fin.id, scope: [e.marketId], chargebackId: cb!.chargebackId, outcome: 'lost', againstRunner: false, note: null });
    expect(await statusOf(e.errandId)).toBe('refunded');
    expect(await escrow(e)).toBe(0n);
    await books(e);
    await expect(resolveChargeback(db(), { adminId: fin.id, scope: 'all', chargebackId: cb!.chargebackId, outcome: 'won', againstRunner: false, note: null }))
      .rejects.toMatchObject({ code: 'already_resolved' });
  });
  it('after payout: a loss against the Runner is recovered from unpaid earnings only, never below zero', async () => {
    const { resolveChargeback } = await import('@/modules/payments/oversight');
    const { makeAdmin } = await import('./helpers');
    const { confirmErrand, completeErrand } = await import('@/modules/errands/fulfilment');
    const { storeImage } = await import('@/modules/media/service');
    const { LocalObjectStore } = await import('@/providers/storage/local');
    const sharp = (await import('sharp')).default;
    const e = await accepted('VC');
    const { intent } = await fund(e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
    const proof = (await storeImage(db(), new LocalObjectStore(`/tmp/claude-0/em-m3cb-${process.pid}`), { ownerId: e.runner.id, marketId: e.marketId, marketCode: 'VC', kind: 'proof', bytes: new Uint8Array(png) })).id;
    await completeErrand(db(), e.runner.id, e.errandId, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });
    await confirmErrand(db(), e.customer.id, e.errandId);
    const cb = await chargeback(`sandbox-${intent.id}`, 10500n, e.currency);
    expect(await statusOf(e.errandId)).toBe('confirmed'); // finished errands aren't frozen
    const fin = await makeAdmin('VC', ['finance']);
    const r = await resolveChargeback(db(), { adminId: fin.id, scope: 'all', chargebackId: cb!.chargebackId, outcome: 'lost', againstRunner: true, note: 'No proof of delivery' });
    expect(r.recoveredMinor).toBe(10000n); // all the Runner had (unpaid), not the full 10,500
    expect(await balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'runner_payable', owner: { type: 'user', id: e.runner.id } })).toBe(0n);
    await books(e);
  });
  it('the same chargeback is recorded once', async () => {
    const { openChargeback } = await import('@/modules/payments/oversight');
    const { asSystem } = await import('../../db/client');
    const e = await accepted('NG');
    const { intent } = await fund(e.customer.id, e.errandId);
    const ev = { chargebackRef: `cb-dup-${intent.id}`, paymentRef: `sandbox-${intent.id}`, amount: { amountMinor: 10500n, currency: e.currency } };
    expect(await asSystem(db(), 't', (tx) => openChargeback(tx, ev))).toBeTruthy();
    expect(await asSystem(db(), 't', (tx) => openChargeback(tx, ev))).toBeNull();
  });
});

describe('reconciliation', () => {
  it('flags provider differences, closes issues that clear, and an admin can mark one handled', async () => {
    const { providerChecks, recordFindings, internalChecks, listIssues, resolveIssue, PROVIDER_KINDS, INTERNAL_KINDS } = await import('@/modules/payments/oversight');
    const { makeAdmin } = await import('./helpers');
    const e = await accepted('NG');
    const { intent } = await fund(e.customer.id, e.errandId);
    const range = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) };
    const m = { id: e.marketId };
    // Provider lists our payment with a different amount, plus one we never recorded.
    const unknown = '00000000-0000-4000-8000-000000000001';
    const f1 = await providerChecks(db(), m, 'sandbox-pay', [
      { intentId: intent.id, amount: { amountMinor: 10400n, currency: 'NGN' } }, { intentId: unknown, amount: { amountMinor: 999n, currency: 'NGN' } }], range);
    // (Other tests' payments in this database also show as missing from this fake provider list; look only at ours.)
    expect(f1.filter((f) => f.subjectKey === intent.id || f.subjectKey === unknown).map((f) => f.kind).sort()).toEqual(['amount_mismatch', 'provider_payment_unrecorded']);
    expect(f1.some((f) => f.kind === 'payment_missing_at_provider')).toBe(true);
    const ours = (fs: { subjectKey: string }[]) => fs.filter((f) => f.subjectKey === intent.id || f.subjectKey === unknown);
    // New problems are reported as opened (the sweep alerts on those); the same ones next run are not.
    expect(ours((await recordFindings(db(), e.marketId, PROVIDER_KINDS, f1)).opened)).toHaveLength(2);
    expect(ours((await recordFindings(db(), e.marketId, PROVIDER_KINDS, f1)).opened)).toHaveLength(0);
    const open = await listIssues(db(), [e.marketId]);
    expect(open.filter((i) => i.subjectKey === intent.id || i.subjectKey === unknown)).toHaveLength(2);
    // Next run: provider agrees → both close automatically.
    const f2 = await providerChecks(db(), m, 'sandbox-pay', [{ intentId: intent.id, amount: { amountMinor: 10500n, currency: 'NGN' } }], range);
    expect(f2.filter((f) => f.subjectKey === intent.id || f.subjectKey === unknown)).toEqual([]);
    await recordFindings(db(), e.marketId, PROVIDER_KINDS, f2);
    expect((await listIssues(db(), [e.marketId])).filter((i) => i.subjectKey === intent.id || i.subjectKey === unknown)).toHaveLength(0);
    // Our own books are clean for this market.
    const internal = await internalChecks(db(), { id: e.marketId, currency: e.currency });
    expect(internal.filter((f) => f.kind === 'trial_balance' || f.kind === 'payouts_in_transit')).toEqual([]);
    // Manual resolution.
    await recordFindings(db(), e.marketId, INTERNAL_KINDS, [{ kind: 'refund_stuck', subjectKey: 'manual-test', detail: {} }]);
    const issue = (await listIssues(db(), 'all')).find((i) => i.subjectKey === 'manual-test')!;
    const fin = await makeAdmin('NG', ['finance']);
    await resolveIssue(db(), { adminId: fin.id, scope: [e.marketId], issueId: issue.id });
    expect((await listIssues(db(), 'all')).some((i) => i.subjectKey === 'manual-test')).toBe(false);
  });
});
