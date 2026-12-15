import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asSystem, asUser } from '../../db/client';
import { errands, errandTips, marketFeeSchedules, payoutItems, paymentIntents, refunds, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { completeErrand, confirmErrand, startErrand } from '@/modules/errands/fulfilment';
import { balanceOf, trialBalance } from '@/modules/payments/ledger';
import { payRunnerNow, saveBankAccount } from '@/modules/payments/payouts';
import { applyPaymentSucceeded, attachCheckout, PaymentError } from '@/modules/payments/service';
import { beginTipFunding, tipForErrand, tipLimitFor, tipsReceived } from '@/modules/payments/tips';
import { storeImage } from '@/modules/media/service';
import { SandboxTransfers } from '@/providers/payouts/sandbox';
import { LocalObjectStore } from '@/providers/storage/local';
import type { ProviderContext } from '@/providers/types';
import { fund } from './pay-helpers';
import { db, expectDbError, makeUser, market } from './helpers';

type Code = 'NG' | 'VC';
const dir = `/tmp/claude-0/em-test-tips-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });
const area = (code: Code) => (code === 'NG' ? 'wuse-2' : 'kingstown');

async function runner(code: Code) {
  const u = await makeUser(code, 'Rita');
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, area(code))));
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [a!.id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
/** A confirmed errand with price 10,000 minor units. */
async function confirmed(code: Code) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, area(code))));
  const c = await makeUser(code, 'Cora');
  const r = await runner(code);
  const { errandId } = await createErrand(db(), {
    customerId: c.id, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'Box', priceMinor: 10000n, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: a!.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  });
  await acceptErrand(db(), r.id, errandId, 10000n);
  await fund(c.id, errandId);
  await startErrand(db(), r.id, errandId);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  const proof = (await storeImage(db(), store, { ownerId: r.id, marketId: m.id, marketCode: code, kind: 'proof', bytes: new Uint8Array(png) })).id;
  await completeErrand(db(), r.id, errandId, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });
  await confirmErrand(db(), c.id, errandId);
  return { m, c, r, errandId };
}
/** Start a tip and have the provider confirm it (optionally with a different amount). */
async function tip(customerId: string, errandId: string, amountMinor: bigint) {
  const { intent } = await beginTipFunding(db(), { customerId, errandId, amountMinor, provider: 'sandbox-pay' });
  await attachCheckout(db(), intent.id, { providerRef: `sandbox-${intent.id}`, checkoutUrl: `/pay/sandbox?i=${intent.id}` });
  return intent;
}
const pay = (intent: { id: string; amountMinor: bigint; currency: string }, amountMinor = intent.amountMinor) =>
  asSystem(db(), 'test pay tip', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: `sandbox-${intent.id}`, amount: { amountMinor, currency: intent.currency } }));
const payable = (m: { id: string; currencyCode: string }, runnerId: string) => balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'runner_payable', owner: { type: 'user', id: runnerId } });
const held = (m: { id: string; currencyCode: string }, errandId: string) => balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'customer_escrow', owner: { type: 'errand', id: errandId } });
const books = async (m: { id: string; currencyCode: string }) => expect(await trialBalance(db(), m.id, m.currencyCode)).toBe(0n);
const rejects = async (p: Promise<unknown>, code: string) => { await expect(p).rejects.toBeInstanceOf(PaymentError); await expect(p).rejects.toMatchObject({ code }); };

describe.each(['NG', 'VC'] as const)('tips — %s', (code) => {
  it('goes whole to the Runner, once, and only the two of them can see it', async () => {
    const { m, c, r, errandId } = await confirmed(code);
    const before = await payable(m, r.id);
    await rejects(beginTipFunding(db(), { customerId: r.id, errandId, amountMinor: 500n, provider: 'sandbox-pay' }), 'not_found');
    await rejects(beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 0n, provider: 'sandbox-pay' }), 'tip_invalid');
    await rejects(beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 10001n, provider: 'sandbox-pay' }), 'tip_too_much');
    expect(await tipLimitFor(db(), (await db().select().from(errands).where(eq(errands.id, errandId)))[0]!)).toBe(10000n);

    const intent = await tip(c.id, errandId, 1500n);
    expect(intent.purpose).toBe('tip');
    expect(intent.amountMinor).toBe(1500n); // no service fee on top
    const r1 = await pay(intent);
    expect(r1.tip).toMatchObject({ errandId, runnerId: r.id, amountMinor: 1500n });
    expect(await payable(m, r.id)).toBe(before + 1500n); // no commission
    expect(await held(m, errandId)).toBe(0n);
    expect((await pay(intent)).tip).toBeUndefined(); // replay: nothing more
    expect(await payable(m, r.id)).toBe(before + 1500n);
    await books(m);

    await rejects(beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 500n, provider: 'sandbox-pay' }), 'already_tipped');
    expect(await tipForErrand(db(), c.claims, errandId)).toMatchObject({ status: 'paid', amountMinor: 1500n });
    expect(await tipForErrand(db(), r.claims, errandId)).toMatchObject({ status: 'paid' });
    const eve = await makeUser(code, 'Eve');
    expect(await tipForErrand(db(), eve.claims, errandId)).toBeNull();
    expect(await tipsReceived(db(), r.id)).toMatchObject({ totalMinor: 1500n, count: 1, recent: [{ errandId, title: 'Parcel', amountMinor: 1500n }] });

    // The database holds the line too.
    const [t] = await db().select().from(errandTips).where(eq(errandTips.errandId, errandId));
    await expectDbError(db().update(errandTips).set({ amountMinor: 1n }).where(eq(errandTips.id, t!.id)), /fixed/);
    await expectDbError(db().update(errandTips).set({ status: 'cancelled' }).where(eq(errandTips.id, t!.id)), /final/);
    await expectDbError(db().delete(errandTips).where(eq(errandTips.id, t!.id)), /./);
    await expectDbError(asUser(db(), c.claims, (tx) => tx.insert(errandTips).values({ ...t!, id: crypto.randomUUID(), status: 'pending', paidAt: null })), /permission denied/);
  });

  it('choosing another amount replaces an unpaid tip; if the old one is paid after all, it is refunded', async () => {
    const { m, c, r, errandId } = await confirmed(code);
    const before = await payable(m, r.id);
    const first = await tip(c.id, errandId, 1000n);
    const again = await beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 1000n, provider: 'sandbox-pay' });
    expect(again).toMatchObject({ reuse: true, intent: { id: first.id } }); // same checkout
    const second = await tip(c.id, errandId, 2000n);
    expect((await db().select().from(paymentIntents).where(eq(paymentIntents.id, first.id)))[0]!.status).toBe('expired');
    // The first checkout is paid anyway: all of it goes back.
    const late = await pay(first);
    expect(late.tip).toBeUndefined();
    expect(late.refundIds).toHaveLength(1);
    expect((await db().select().from(refunds).where(eq(refunds.id, late.refundIds[0]!)))[0]).toMatchObject({ amountMinor: 1000n, reasonCode: 'replaced_tip' });
    // A wrong amount is refunded too, and the tip isn't paid.
    const wrong = await pay(second, 1999n);
    expect(wrong.tip).toBeUndefined();
    expect(wrong.refundIds).toHaveLength(1);
    expect(await payable(m, r.id)).toBe(before);
    expect(await tipForErrand(db(), c.claims, errandId)).toBeNull();
    // They can still tip.
    expect((await pay(await tip(c.id, errandId, 700n))).tip?.amountMinor).toBe(700n);
    await books(m);
  });

  it('only for confirmed errands, for 14 days, and up to the market limit', async () => {
    const { m, c, errandId } = await confirmed(code);
    await db().update(errands).set({ confirmedAt: new Date(Date.now() - 15 * 86_400_000) }).where(eq(errands.id, errandId));
    await rejects(beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 100n, provider: 'sandbox-pay' }), 'tip_closed');
    // The database refuses it as well.
    const [e] = await db().select().from(errands).where(eq(errands.id, errandId));
    await expectDbError(db().insert(errandTips).values({ id: crypto.randomUUID(), marketId: m.id, errandId, customerId: c.id, runnerId: e!.runnerId!, amountMinor: 100n, currency: e!.currency }), /14 days/);
    await db().update(errands).set({ confirmedAt: new Date() }).where(eq(errands.id, errandId));

    // A market can set a lower limit.
    await db().update(marketFeeSchedules).set({ tipMaxMinor: 2000n }).where(eq(marketFeeSchedules.id, e!.feeScheduleId!));
    try {
      await rejects(beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 2001n, provider: 'sandbox-pay' }), 'tip_too_much');
      await expectDbError(db().insert(errandTips).values({ id: crypto.randomUUID(), marketId: m.id, errandId, customerId: c.id, runnerId: e!.runnerId!, amountMinor: 2001n, currency: e!.currency }), /limit/);
      expect((await tip(c.id, errandId, 2000n)).amountMinor).toBe(2000n);
    } finally {
      await db().update(marketFeeSchedules).set({ tipMaxMinor: null }).where(eq(marketFeeSchedules.id, e!.feeScheduleId!));
    }
  });
});

describe('tips are paid out with earnings', () => {
  it('Nigeria: an automated payout after the tip pays exactly the tip, listed against the errand', async () => {
    const { m, c, r, errandId } = await confirmed('NG');
    const transfers = new SandboxTransfers();
    const ctx: ProviderContext = { market: { id: m.id, code: 'NG', currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
    const { recipientRef } = await transfers.registerRecipient(ctx, { accountNumber: '0123456789' });
    await saveBankAccount(db(), { userId: r.id, marketId: m.id, bankCode: 'SBX001', bankName: 'Sandbox Bank A', branchCode: null, accountNumber: '0123456789', accountName: 'RITA', nameVerified: true, recipientRef });
    const mk = { id: m.id, currency: m.currencyCode };
    expect((await payRunnerNow(db(), r.id, mk, transfers, ctx))?.status).toBe('paid');
    await pay(await tip(c.id, errandId, 1200n));
    const p = await payRunnerNow(db(), r.id, mk, transfers, ctx);
    expect(p?.status).toBe('paid');
    expect(await db().select({ errandId: payoutItems.errandId, amountMinor: payoutItems.amountMinor }).from(payoutItems).where(eq(payoutItems.payoutId, p!.id)))
      .toEqual([{ errandId, amountMinor: 1200n }]);
    expect(await payable(m, r.id)).toBe(0n);
    await books(m);
  });
});

// ── Notes, chargebacks, account deletion and the health dashboard (docs/architecture/20) ──
describe('tip notes', () => {
  it('a note goes with the tip to the Runner; changing it replaces the unpaid tip; it can only be cleared', async () => {
    const { m, c, r, errandId } = await confirmed('NG');
    const first = await beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 1000n, note: '  Thanks   a lot ', provider: 'sandbox-pay' });
    await attachCheckout(db(), first.intent.id, { providerRef: `sandbox-${first.intent.id}`, checkoutUrl: `/pay/sandbox?i=${first.intent.id}` });
    const same = await beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 1000n, note: 'Thanks a lot', provider: 'sandbox-pay' });
    expect(same.reuse).toBe(true);
    const changed = await beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 1000n, note: 'You were quick', provider: 'sandbox-pay' });
    expect(changed.reuse).toBe(false);
    await pay(changed.intent);
    const seen = await tipForErrand(db(), r.claims, errandId);
    expect([seen?.status, seen?.note]).toEqual(['paid', 'You were quick']);
    expect((await tipsReceived(db(), r.id)).recent.find((x) => x.errandId === errandId)?.note).toBe('You were quick');
    await expectDbError(db().update(errandTips).set({ note: 'Rewritten' }).where(eq(errandTips.id, seen!.id)), /can only be cleared/);
    await expectDbError(db().update(errandTips).set({ note: 'x'.repeat(201) }).where(eq(errandTips.id, seen!.id)), /./);
    await books(m);
  });

  it('account deletion clears the notes a customer wrote, and keeps the tip', async () => {
    const { c, errandId } = await confirmed('VC');
    const intent = (await beginTipFunding(db(), { customerId: c.id, errandId, amountMinor: 500n, note: 'Cheers', provider: 'sandbox-pay' })).intent;
    await pay(intent);
    const { deleteAccount } = await import('@/modules/identity/deletion');
    const out = await deleteAccount(db(), c.id);
    expect(out.ok).toBe(true);
    const [t] = await db().select().from(errandTips).where(eq(errandTips.paymentIntentId, intent.id));
    expect([t!.status, t!.note, t!.amountMinor]).toEqual(['paid', null, 500n]);
  });
});

describe('a tip the bank takes back', () => {
  it('a lost chargeback marks the tip refunded; finance can recover it from the Runner; books stay balanced', async () => {
    const { m, c, r, errandId } = await confirmed('NG');
    const intent = await tip(c.id, errandId, 2000n);
    await pay(intent);
    const { openChargeback, resolveChargeback } = await import('@/modules/payments/oversight');
    const cb = await asSystem(db(), 't', (tx) => openChargeback(tx, { chargebackRef: `cb-${intent.id}`, paymentRef: `sandbox-${intent.id}`, amount: { amountMinor: 2000n, currency: intent.currency } }));
    expect((await db().select().from(errands).where(eq(errands.id, errandId)))[0]!.status).toBe('confirmed'); // a done errand isn't frozen
    const { makeAdmin } = await import('./helpers');
    const fin = await makeAdmin('NG', ['finance']);
    const before = await payable(m, r.id);
    const res = await resolveChargeback(db(), { adminId: fin.id, scope: [m.id], chargebackId: cb!.chargebackId, outcome: 'lost', againstRunner: true, note: null });
    expect(res.recoveredMinor).toBe(2000n);
    expect(await payable(m, r.id)).toBe(before - 2000n);
    const [t] = await db().select().from(errandTips).where(eq(errandTips.paymentIntentId, intent.id));
    expect([t!.status, t!.paidAt !== null]).toEqual(['refunded', true]);
    await expectDbError(db().update(errandTips).set({ status: 'paid' }).where(eq(errandTips.id, t!.id)), /final/);
    await books(m);
  });
});

describe('health dashboard', () => {
  it('counts tips paid in the period', async () => {
    const { m, c, errandId } = await confirmed('VC');
    const { marketHealth } = await import('@/modules/insights/service');
    const now = Date.now();
    const window = { from: new Date(now - 86_400_000), to: new Date(now + 60_000), prevFrom: new Date(now - 2 * 86_400_000), prevTo: new Date(now - 86_400_000), days: [] };
    const before = (await marketHealth(db(), { marketId: m.id, timezone: m.timezone, scope: 'all', window })).current;
    await pay(await tip(c.id, errandId, 700n));
    const after = (await marketHealth(db(), { marketId: m.id, timezone: m.timezone, scope: 'all', window })).current;
    expect([after.tips - before.tips, after.tipCount - before.tipCount]).toEqual([700n, 1]);
  });
});
