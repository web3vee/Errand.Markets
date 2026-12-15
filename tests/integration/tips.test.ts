import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asSystem } from '../../db/client';
import { errandEvents, errands, ledgerTransactions, paymentIntents, payoutItems, payouts, refunds, runnerProfiles, serviceAreas, tips } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { completeErrand, confirmErrand, startErrand } from '@/modules/errands/fulfilment';
import { storeImage } from '@/modules/media/service';
import { balanceOf, trialBalance } from '@/modules/payments/ledger';
import { createDraftBatch, earningsFor, payRunnerNow, saveBankAccount } from '@/modules/payments/payouts';
import { applyPaymentSucceeded, attachCheckout } from '@/modules/payments/service';
import { beginTip, tipForErrand, tipsForRunner } from '@/modules/payments/tips';
import { marketHealth } from '@/modules/insights/service';
import { SandboxTransfers } from '@/providers/payouts/sandbox';
import { LocalObjectStore } from '@/providers/storage/local';
import type { ProviderContext } from '@/providers/types';
import { marketConfig } from '../fixtures/markets';
import { fund } from './pay-helpers';
import { claimsFor, db, expectDbError, makeAdmin, makeUser, market } from './helpers';

/** Tips (docs/architecture/20), in every market the test database holds that has tips on. */
const CODES = ['NG', 'VC', 'XW'] as const;
type Code = (typeof CODES)[number];
const dir = `/tmp/claude-0/em-test-tips-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });
const settings = (code: Code) => marketConfig(code).tips!;
const preset = (code: Code) => BigInt(settings(code).presetsMinor[0]!);

async function firstArea(code: Code) {
  const m = await market(code);
  return (await db().select().from(serviceAreas).where(eq(serviceAreas.marketId, m.id)).orderBy(serviceAreas.sort))[0]!;
}
async function runner(code: Code) {
  const u = await makeUser(code, 'Rita');
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await firstArea(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}

/** A confirmed errand; the Runner earned `priceMinor`. */
async function confirmed(code: Code, priceMinor = 10000n, confirm = true) {
  const m = await market(code);
  const area = await firstArea(code);
  const customer = await makeUser(code, 'Cora');
  const r = await runner(code);
  const { errandId } = await createErrand(db(), {
    customerId: customer.id, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'Box', priceMinor, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  });
  await acceptErrand(db(), r.id, errandId, priceMinor);
  await fund(customer.id, errandId);
  await startErrand(db(), r.id, errandId);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  const proof = (await storeImage(db(), store, { ownerId: r.id, marketId: m.id, marketCode: code, kind: 'proof', bytes: new Uint8Array(png) })).id;
  await completeErrand(db(), r.id, errandId, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });
  if (confirm) await confirmErrand(db(), customer.id, errandId);
  return { customer, runner: r, errandId, marketId: m.id, currency: m.currencyCode };
}
type Done = Awaited<ReturnType<typeof confirmed>>;

const begin = (code: Code, e: Done, amountMinor: bigint | null, over: { note?: string | null; customerId?: string; now?: Date } = {}) =>
  beginTip(db(), { customerId: over.customerId ?? e.customer.id, errandId: e.errandId, amountMinor, note: over.note ?? null, provider: 'sandbox-pay', settings: settings(code) }, over.now);

/** The provider confirms a tip payment (as a verified webhook would). */
async function pay(intent: { id: string; amountMinor: bigint; currency: string }, amountMinor = intent.amountMinor) {
  return asSystem(db(), 'test tip pay', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: `sandbox-${intent.id}`, amount: { amountMinor, currency: intent.currency } }));
}
async function tipAndPay(code: Code, e: Done, amountMinor = preset(code), note: string | null = null) {
  const { intent } = await begin(code, e, amountMinor, { note });
  await attachCheckout(db(), intent.id, { providerRef: `sandbox-${intent.id}`, checkoutUrl: `/pay/sandbox?i=${intent.id}` });
  return { intent, result: await pay(intent) };
}
const payable = (e: Done) => balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'runner_payable', owner: { type: 'user', id: e.runner.id } });
const escrow = (e: Done) => balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'customer_escrow', owner: { type: 'errand', id: e.errandId } });
const books = async (e: Done) => expect(await trialBalance(db(), e.marketId, e.currency)).toBe(0n);

describe.each(CODES)('tips in %s', (code) => {
  it('a paid tip goes to the Runner in full, through escrow and back to zero', async () => {
    const e = await confirmed(code);
    const before = await payable(e);
    const { intent, result } = await tipAndPay(code, e, preset(code), '  Thanks   so much! ');
    expect(intent.purpose).toBe('tip');
    expect(result.tip).toMatchObject({ errandId: e.errandId, runnerId: e.runner.id, customerId: e.customer.id, amountMinor: preset(code) });
    expect(result.refundIds).toEqual([]);
    expect(await payable(e)).toBe(before + preset(code));
    expect(await escrow(e)).toBe(0n);
    await books(e);
    const [t] = await db().select().from(tips).where(eq(tips.errandId, e.errandId));
    expect([t!.status, t!.note, t!.paidAt !== null]).toEqual(['paid', 'Thanks so much!', true]);
    const kinds = (await db().select({ k: ledgerTransactions.kind }).from(ledgerTransactions).where(eq(ledgerTransactions.paymentIntentId, intent.id))).map((x) => x.k).sort();
    expect(kinds).toEqual(['tip_funded', 'tip_released']);
    expect((await db().select().from(errandEvents).where(and(eq(errandEvents.errandId, e.errandId), eq(errandEvents.event, 'tip_paid')))).length).toBe(1);
    // The Runner's earnings and tips list show it; a replayed confirmation changes nothing.
    expect((await earningsFor(db(), e.runner.id, { id: e.marketId, currency: e.currency })).availableMinor).toBe(before + preset(code));
    const mine = await tipsForRunner(db(), e.runner.id, e.marketId);
    expect([mine.count, mine.totalMinor, mine.recent[0]!.title]).toEqual([1, preset(code), 'Parcel']);
    expect((await pay(intent)).tip).toBeUndefined();
    expect(await payable(e)).toBe(before + preset(code));
  });

  it('any amount up to the market maximum; never above it, zero, or with tips off', async () => {
    const e = await confirmed(code);
    const max = BigInt(settings(code).maxMinor);
    await expect(begin(code, e, max + 1n)).rejects.toMatchObject({ code: 'tip_too_large' });
    await expect(begin(code, e, 0n)).rejects.toMatchObject({ code: 'invalid_amount' });
    await expect(begin(code, e, null)).rejects.toMatchObject({ code: 'invalid_amount' });
    await expect(beginTip(db(), { customerId: e.customer.id, errandId: e.errandId, amountMinor: 100n, note: null, provider: 'sandbox-pay', settings: null }))
      .rejects.toMatchObject({ code: 'tips_off' });
    const { intent } = await begin(code, e, max);
    expect(intent.amountMinor).toBe(max);
  });
});

describe('who can tip, and when', () => {
  it('only the customer, only once confirmed, only within the window, and only once', async () => {
    const e = await confirmed('NG');
    await expect(begin('NG', e, 50_000n, { customerId: e.runner.id })).rejects.toMatchObject({ code: 'not_found' });
    const stranger = await makeUser('NG', 'Sam');
    await expect(begin('NG', e, 50_000n, { customerId: stranger.id })).rejects.toMatchObject({ code: 'not_found' });
    const [row] = await db().select().from(errands).where(eq(errands.id, e.errandId));
    await expect(begin('NG', e, 50_000n, { now: new Date(row!.confirmedAt!.getTime() + 7 * 86_400_000 + 1000) })).rejects.toMatchObject({ code: 'tip_closed' });
    await tipAndPay('NG', e);
    await expect(begin('NG', e, 50_000n)).rejects.toMatchObject({ code: 'already_tipped' });
  });

  it('not before the errand is confirmed', async () => {
    const e = await confirmed('VC', 10000n, false); // done, waiting for the customer to confirm
    await expect(begin('VC', e, 500n)).rejects.toMatchObject({ code: 'wrong_status' });
  });
});

describe('changing a tip at checkout', () => {
  it('the same tip resumes its checkout; a new amount replaces it, and the old checkout paying later is refunded', async () => {
    const e = await confirmed('NG');
    const first = await begin('NG', e, 50_000n);
    await attachCheckout(db(), first.intent.id, { providerRef: `sandbox-${first.intent.id}`, checkoutUrl: `/pay/sandbox?i=${first.intent.id}` });
    const again = await begin('NG', e, 50_000n);
    expect([again.reuse, again.intent.id]).toEqual([true, first.intent.id]);

    const second = await begin('NG', e, 100_000n, { note: 'Great job' });
    expect(second.reuse).toBe(false);
    expect((await db().select().from(paymentIntents).where(eq(paymentIntents.id, first.intent.id)))[0]!.status).toBe('expired');
    expect((await db().select().from(tips).where(eq(tips.id, first.tipId)))[0]!.status).toBe('cancelled');

    const before = await payable(e);
    const late = await pay(first.intent);
    expect(late.tip).toBeUndefined();
    expect(late.refundIds.length).toBe(1);
    expect((await db().select().from(refunds).where(eq(refunds.id, late.refundIds[0]!)))[0]!.reasonCode).toBe('late_tip');
    expect(await payable(e)).toBe(before);

    const ok = await pay(second.intent);
    expect(ok.tip?.amountMinor).toBe(100_000n);
    expect(await payable(e)).toBe(before + 100_000n);
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });

  it('a payment for the wrong amount is refunded and the tip cancelled', async () => {
    const e = await confirmed('VC');
    const { intent, tipId } = await begin('VC', e, 1000n);
    const r = await pay(intent, 999n);
    expect(r.tip).toBeUndefined();
    expect((await db().select().from(refunds).where(eq(refunds.id, r.refundIds[0]!)))[0]!.reasonCode).toBe('amount_mismatch');
    expect((await db().select().from(tips).where(eq(tips.id, tipId)))[0]!.status).toBe('cancelled');
    await books(e);
  });
});

describe('tips are paid out with earnings', () => {
  const transfers = new SandboxTransfers();
  const ctx = async (): Promise<ProviderContext> => {
    const m = await market('NG');
    return { market: { id: m.id, code: 'NG', currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
  };

  it('Nigeria: a tip after the errand was paid out goes in a payout of its own', async () => {
    const e = await confirmed('NG');
    const { recipientRef } = await transfers.registerRecipient(await ctx(), { accountNumber: '0123456789' });
    await saveBankAccount(db(), { userId: e.runner.id, marketId: e.marketId, bankCode: 'SBX001', bankName: 'Sandbox Bank A', branchCode: null, accountNumber: '0123456789', accountName: 'ADA OBI', nameVerified: true, recipientRef });
    const first = await payRunnerNow(db(), e.runner.id, { id: e.marketId, currency: e.currency }, transfers, await ctx());
    expect(first?.status).toBe('paid');
    expect((await db().select().from(errands).where(eq(errands.id, e.errandId)))[0]!.status).toBe('paid_out');

    await tipAndPay('NG', e, 100_000n);
    const second = await payRunnerNow(db(), e.runner.id, { id: e.marketId, currency: e.currency }, transfers, await ctx());
    expect(second?.status).toBe('paid');
    const [p] = await db().select().from(payouts).where(eq(payouts.id, second!.id));
    expect(p!.amountMinor).toBe(100_000n);
    expect(await db().select({ errandId: payoutItems.errandId, amountMinor: payoutItems.amountMinor }).from(payoutItems).where(eq(payoutItems.payoutId, p!.id)))
      .toEqual([{ errandId: e.errandId, amountMinor: 100_000n }]);
    expect(await payable(e)).toBe(0n);
    await books(e);
  });

  it('Saint Vincent: earnings and a tip on the same errand go in one batch line', async () => {
    const e = await confirmed('VC', 10000n);
    await saveBankAccount(db(), { userId: e.runner.id, marketId: e.marketId, bankCode: null, bankName: 'Test Bank SVG', branchCode: '0042', accountNumber: `77${Date.now()}`.slice(0, 12), accountName: 'Kim Runner', nameVerified: false, recipientRef: null });
    await tipAndPay('VC', e, 2000n);
    await createDraftBatch(db(), { id: e.marketId, currency: e.currency }, null);
    const [p] = await db().select().from(payouts).where(eq(payouts.runnerId, e.runner.id));
    expect(p!.amountMinor).toBe(12000n);
    expect(await db().select({ amountMinor: payoutItems.amountMinor }).from(payoutItems).where(eq(payoutItems.payoutId, p!.id))).toEqual([{ amountMinor: 12000n }]);
  });
});

describe('who sees a tip', () => {
  it('the customer and the Runner; nobody else', async () => {
    const e = await confirmed('NG');
    await tipAndPay('NG', e, 50_000n, 'Thank you');
    expect((await tipForErrand(db(), e.customer.claims, e.errandId))?.amountMinor).toBe(50_000n);
    expect((await tipForErrand(db(), e.runner.claims, e.errandId))?.note).toBe('Thank you');
    const stranger = await makeUser('NG', 'Sam');
    expect(await tipForErrand(db(), stranger.claims, e.errandId)).toBeNull();
    expect(await tipForErrand(db(), claimsFor(e.runner.id), e.errandId)).not.toBeNull();
  });
});

describe('database rules', () => {
  it('a tip must match its errand, its amount is fixed, and it is never deleted', async () => {
    const e = await confirmed('NG');
    const other = await makeUser('NG', 'Oli');
    await expectDbError(db().insert(tips).values({ id: crypto.randomUUID(), marketId: e.marketId, errandId: e.errandId, customerId: e.customer.id, runnerId: other.id, amountMinor: 100n, currency: e.currency }),
      /must match its errand/);
    const { tipId } = await begin('NG', e, 50_000n);
    await expectDbError(db().update(tips).set({ amountMinor: 1n }).where(eq(tips.id, tipId)), /fixed/);
    await expectDbError(db().delete(tips).where(eq(tips.id, tipId)), /./);
  });
});

describe('a tip the bank takes back', () => {
  it('a lost chargeback marks the tip refunded and keeps the books balanced', async () => {
    const e = await confirmed('NG');
    const { intent } = await tipAndPay('NG', e, 50_000n);
    const { openChargeback, resolveChargeback } = await import('@/modules/payments/oversight');
    const cb = await asSystem(db(), 't', (tx) => openChargeback(tx, { chargebackRef: `cb-${intent.id}`, paymentRef: `sandbox-${intent.id}`, amount: { amountMinor: 50_000n, currency: e.currency } }));
    expect((await db().select().from(errands).where(eq(errands.id, e.errandId)))[0]!.status).toBe('confirmed'); // a done errand isn't frozen
    const fin = await makeAdmin('NG', ['finance']);
    const before = await payable(e);
    const r = await resolveChargeback(db(), { adminId: fin.id, scope: [e.marketId], chargebackId: cb!.chargebackId, outcome: 'lost', againstRunner: true, note: null });
    expect(r.recoveredMinor).toBe(50_000n);
    expect(await payable(e)).toBe(before - 50_000n);
    expect((await db().select().from(tips).where(eq(tips.paymentIntentId, intent.id)))[0]!.status).toBe('refunded');
    await books(e);
  });
});

describe('health dashboard', () => {
  it('counts tips paid in the period', async () => {
    const e = await confirmed('VC');
    const m = await market('VC');
    const now = new Date();
    const window = { from: new Date(now.getTime() - 86_400_000), to: new Date(now.getTime() + 60_000), prevFrom: new Date(now.getTime() - 2 * 86_400_000), prevTo: new Date(now.getTime() - 86_400_000), days: [] };
    const before = (await marketHealth(db(), { marketId: m.id, timezone: m.timezone, scope: 'all', window })).current;
    await tipAndPay('VC', e, 1000n);
    const after = (await marketHealth(db(), { marketId: m.id, timezone: m.timezone, scope: 'all', window })).current;
    expect(after.tips - before.tips).toBe(1000n);
    expect(after.tipCount - before.tipCount).toBe(1);
  });
});
