import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asSystem } from '../../db/client';
import { errands, paymentIntents, payoutItems, promoCodes, promoRedemptions, referrals, refunds, runnerProfiles, serviceAreas, users } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { cancelByCustomer, completeErrand, confirmErrand, startErrand } from '@/modules/errands/fulfilment';
import { balanceOf, trialBalance } from '@/modules/payments/ledger';
import { payRunnerNow, saveBankAccount } from '@/modules/payments/payouts';
import { applyPaymentSucceeded, attachCheckout, beginFunding, PaymentError } from '@/modules/payments/service';
import { checkoutPreview, createPromo, PromoError } from '@/modules/growth/promos';
import { claimReferral, inviteFor, myReferrals, ReferralError, referralsDue, saveProgram, settleReferrals } from '@/modules/growth/referrals';
import { storeImage } from '@/modules/media/service';
import { SandboxTransfers } from '@/providers/payouts/sandbox';
import { LocalObjectStore } from '@/providers/storage/local';
import type { ProviderContext } from '@/providers/types';
import { db, expectDbError, makeUser, market } from './helpers';

const dir = `/tmp/claude-0/em-test-growth-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });
const code = () => `T${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
type M = Awaited<ReturnType<typeof market>>;

async function area(m: M) {
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, 'wuse-2')));
  return a!;
}
async function runner(name = 'Rita') {
  const u = await makeUser('NG', name);
  const m = await market('NG');
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await area(m)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
/** An accepted errand worth 10,000 (+ service fee). */
async function accepted(customerId: string, runnerId: string, estimate = 0n) {
  const m = await market('NG');
  const { errandId } = await createErrand(db(), {
    customerId, marketId: m.id, categoryKey: estimate ? 'shopping' : 'delivery', title: 'Parcel', description: 'Box', priceMinor: 10000n, requiresPurchase: estimate > 0n,
    items: estimate ? [{ name: 'Bread', qty: 1, estUnitPriceMinor: estimate }] : [],
    windowKind: 'asap', windowEnd: null, mediaIds: [],
    publish: true, stops: [{ kind: 'dropoff', serviceAreaId: (await area(m)).id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  });
  await acceptErrand(db(), runnerId, errandId, 10000n);
  return errandId;
}
async function pay(customerId: string, errandId: string, promoCode: string | null = null, amount?: bigint) {
  const { intent } = await beginFunding(db(), { customerId, errandId, provider: 'sandbox-pay', promoCode });
  await attachCheckout(db(), intent.id, { providerRef: `sandbox-${intent.id}`, checkoutUrl: `/pay/sandbox?i=${intent.id}` });
  const r = await asSystem(db(), 'test pay', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: `sandbox-${intent.id}`, amount: { amountMinor: amount ?? intent.amountMinor, currency: intent.currency } }));
  return { intent, ...r };
}
async function finish(runnerId: string, customerId: string, errandId: string) {
  const m = await market('NG');
  await startErrand(db(), runnerId, errandId);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  const proof = (await storeImage(db(), store, { ownerId: runnerId, marketId: m.id, marketCode: 'NG', kind: 'proof', bytes: new Uint8Array(png) })).id;
  await completeErrand(db(), runnerId, errandId, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });
  await confirmErrand(db(), customerId, errandId);
}
const held = (m: M, errandId: string) => balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'customer_escrow', owner: { type: 'errand', id: errandId } });
const credit = (m: M, userId: string) => balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'customer_credit', owner: { type: 'user', id: userId } });
const marketing = (m: M) => balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'marketing_expense', owner: { type: 'platform' } });
const books = async (m: M) => expect(await trialBalance(db(), m.id, m.currencyCode)).toBe(0n);
async function fixedPromo(amountMinor: bigint, extra: Partial<Parameters<typeof createPromo>[3]> = {}) {
  const m = await market('NG');
  const admin = await makeUser('NG', 'Fin');
  const c = code();
  const id = await createPromo(db(), admin.id, m.id, { code: c.toLowerCase(), kind: 'fixed', amountMinor, percentBps: null, maxDiscountMinor: null, startsAt: null, endsAt: null, maxUses: null, firstErrandOnly: false, note: null, ...extra });
  return { id, code: c };
}

describe('promo codes', () => {
  it('takes the discount off the card; escrow still holds the full price; the Runner is paid in full', async () => {
    const m = await market('NG');
    const c = await makeUser('NG', 'Cora');
    const r = await runner();
    const errandId = await accepted(c.id, r.id);
    const promo = await fixedPromo(2500n);
    const before = await marketing(m);
    const preview = await checkoutPreview(db(), { customerId: c.id, errandId, totalMinor: 0n, code: promo.code });
    expect(preview).not.toBeNull();
    const { intent, funded } = await pay(c.id, errandId, ` ${promo.code.toLowerCase()} `);
    expect(funded?.errandId).toBe(errandId);
    expect(intent.promoMinor).toBe(2500n);
    const total = intent.amountMinor + 2500n;
    expect(await held(m, errandId)).toBe(total);
    expect(await marketing(m) - before).toBe(2500n);
    expect(await db().select({ amountMinor: promoRedemptions.amountMinor }).from(promoRedemptions).where(eq(promoRedemptions.paymentIntentId, intent.id))).toEqual([{ amountMinor: 2500n }]);
    await finish(r.id, c.id, errandId);
    expect(await held(m, errandId)).toBe(0n);
    expect(await balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'runner_payable', owner: { type: 'user', id: r.id } })).toBeGreaterThanOrEqual(9000n);
    // Once per customer.
    const second = await accepted(c.id, r.id);
    await expect(beginFunding(db(), { customerId: c.id, errandId: second, provider: 'sandbox-pay', promoCode: promo.code })).rejects.toThrow(new PaymentError('promo_already_used'));
    await books(m);
  });

  it('refuses codes that are unknown, off, used up, not started, ended or for first errands only', async () => {
    const c = await makeUser('NG', 'Cora');
    const other = await makeUser('NG', 'Olu');
    const r = await runner();
    const e1 = await accepted(c.id, r.id);
    const tryCode = (customerId: string, errandId: string, promoCode: string) => beginFunding(db(), { customerId, errandId, provider: 'sandbox-pay', promoCode });
    await expect(tryCode(c.id, e1, 'NOPE123')).rejects.toThrow(new PaymentError('promo_unknown'));
    const off = await fixedPromo(100n);
    await db().update(promoCodes).set({ active: false }).where(eq(promoCodes.id, off.id));
    await expect(tryCode(c.id, e1, off.code)).rejects.toThrow(new PaymentError('promo_inactive'));
    const later = await fixedPromo(100n, { startsAt: new Date(Date.now() + 86_400_000) });
    await expect(tryCode(c.id, e1, later.code)).rejects.toThrow(new PaymentError('promo_not_started'));
    const ended = await fixedPromo(100n, { startsAt: new Date(Date.now() - 2 * 86_400_000), endsAt: new Date(Date.now() - 86_400_000) });
    await expect(tryCode(c.id, e1, ended.code)).rejects.toThrow(new PaymentError('promo_ended'));
    const once = await fixedPromo(100n, { maxUses: 1 });
    await pay(c.id, e1, once.code);
    const e2 = await accepted(other.id, r.id);
    await expect(tryCode(other.id, e2, once.code)).rejects.toThrow(new PaymentError('promo_used_up'));
    const first = await fixedPromo(100n, { firstErrandOnly: true });
    const e3 = await accepted(c.id, r.id);
    await expect(tryCode(c.id, e3, first.code)).rejects.toThrow(new PaymentError('promo_first_errand'));
    expect((await pay(other.id, e2, first.code)).intent.promoMinor).toBe(100n);
  });

  it('never discounts below the item estimate plus one unit, and percent codes skip item money', async () => {
    const c = await makeUser('NG', 'Cora');
    const r = await runner();
    const errandId = await accepted(c.id, r.id, 5000n);
    const admin = await makeUser('NG', 'Fin');
    const m = await market('NG');
    const pct = code();
    await createPromo(db(), admin.id, m.id, { code: pct, kind: 'percent', amountMinor: null, percentBps: 5000, maxDiscountMinor: 3000n, startsAt: null, endsAt: null, maxUses: null, firstErrandOnly: false, note: null });
    const { intent } = await beginFunding(db(), { customerId: c.id, errandId, provider: 'sandbox-pay', promoCode: pct });
    expect(intent.promoMinor).toBe(3000n); // 50 % of the fees, capped
    const big = await fixedPromo(10_000_000n);
    const { intent: i2 } = await beginFunding(db(), { customerId: c.id, errandId, provider: 'sandbox-pay', promoCode: big.code });
    expect(i2.amountMinor).toBe(5000n); // the shopping estimate is still paid by card
    expect(await db().select({ status: paymentIntents.status }).from(paymentIntents).where(eq(paymentIntents.id, intent.id))).toEqual([{ status: 'expired' }]);
  });

  it('a cancelled discounted errand refunds the card part and returns the rest; the code can be used again', async () => {
    const m = await market('NG');
    const c = await makeUser('NG', 'Cora');
    const r = await runner();
    const errandId = await accepted(c.id, r.id);
    const promo = await fixedPromo(4000n);
    const before = await marketing(m);
    const { intent } = await pay(c.id, errandId, promo.code);
    await cancelByCustomer(db(), c.id, errandId, null);
    const rows = await db().select({ amountMinor: refunds.amountMinor }).from(refunds).where(eq(refunds.errandId, errandId));
    const back = rows.reduce((s, x) => s + x.amountMinor, 0n);
    expect(back).toBeLessThanOrEqual(intent.amountMinor);
    expect(await held(m, errandId)).toBe(0n);
    // Card first, then the promo part goes back to marketing; anything kept is the Runner's cancellation fee.
    const fee = await balanceOf(db(), { marketId: m.id, currency: m.currencyCode, purpose: 'runner_payable', owner: { type: 'user', id: r.id } });
    const spent = await marketing(m) - before;
    expect(back).toBe(intent.amountMinor + 4000n - fee > intent.amountMinor ? intent.amountMinor : intent.amountMinor + 4000n - fee);
    expect(back + (4000n - spent)).toBe(intent.amountMinor + 4000n - fee);
    const [red] = await db().select().from(promoRedemptions).where(eq(promoRedemptions.paymentIntentId, intent.id));
    expect(red!.releasedAt !== null).toBe(spent === 0n);
    await books(m);
  });

  it('the database keeps codes and discounts honest', async () => {
    const m = await market('NG');
    await expectDbError(asSystem(db(), 't', (tx) => tx.insert(promoCodes).values({ id: crypto.randomUUID(), marketId: m.id, code: 'bad code', kind: 'fixed', amountMinor: 1n })), /promo_codes_code/);
    await expectDbError(asSystem(db(), 't', (tx) => tx.insert(promoCodes).values({ id: crypto.randomUUID(), marketId: m.id, code: code(), kind: 'percent', amountMinor: 1n })), /promo_codes_kind/);
    const p = await fixedPromo(100n);
    await expectDbError(asSystem(db(), 't', (tx) => tx.update(promoCodes).set({ amountMinor: 999n }).where(eq(promoCodes.id, p.id))), /terms are fixed/);
    const c = await makeUser('NG', 'Cora');
    const r = await runner();
    const { intent } = await beginFunding(db(), { customerId: c.id, errandId: await accepted(c.id, r.id), provider: 'sandbox-pay', promoCode: p.code });
    await expectDbError(asSystem(db(), 't', (tx) => tx.update(paymentIntents).set({ promoMinor: 0n, promoCodeId: null }).where(eq(paymentIntents.id, intent.id))), /discounts are fixed/);
    await expect(createPromo(db(), c.id, m.id, { code: p.code, kind: 'fixed', amountMinor: 5n, percentBps: null, maxDiscountMinor: null, startsAt: null, endsAt: null, maxUses: null, firstErrandOnly: false, note: null }))
      .rejects.toThrow(new PromoError('code_taken'));
  });
});

describe('referrals', () => {
  async function program(on = true) {
    const m = await market('NG');
    const admin = await makeUser('NG', 'Fin');
    await saveProgram(db(), admin.id, m.id, { active: on, rewardMinor: 1500n, runnerBonusMinor: 5000n, runnerErrands: 1, maxPerReferrer: 50 });
  }

  it('both people get credit when the invited customer’s first errand is confirmed, and credit pays part of the next one', async () => {
    await program();
    const m = await market('NG');
    const a = await makeUser('NG', 'Ada Okafor');
    const b = await makeUser('NG', 'Ben');
    const r = await runner();
    const mine = await myReferrals(db(), a.id);
    expect(mine.code).toMatch(/^[A-Z2-9]{8}$/);
    expect((await myReferrals(db(), a.id)).code).toBe(mine.code); // stable
    expect(await inviteFor(db(), m.id, mine.code.toLowerCase())).toMatchObject({ firstName: 'Ada', rewardMinor: 1500n });
    await expect(claimReferral(db(), a.id, mine.code)).rejects.toThrow(new ReferralError('own_code'));
    await claimReferral(db(), b.id, mine.code);
    await expect(claimReferral(db(), b.id, mine.code)).rejects.toThrow(new ReferralError('already_invited'));
    expect((await myReferrals(db(), b.id)).invitedBy?.name).toBe('Ada Okafor');

    const e1 = await accepted(b.id, r.id);
    await pay(b.id, e1);
    expect(await settleReferrals(db(), e1)).toEqual([]); // not confirmed yet
    await finish(r.id, b.id, e1);
    expect(await referralsDue(db())).toContain(e1);
    const rewards = await settleReferrals(db(), e1);
    expect(rewards.map((x) => x.reason).sort()).toEqual(['invited', 'inviter']);
    expect(await settleReferrals(db(), e1)).toEqual([]); // once
    expect(await credit(m, a.id)).toBe(1500n);
    expect(await credit(m, b.id)).toBe(1500n);

    // The credit is used automatically on B's next errand.
    const e2 = await accepted(b.id, r.id);
    const { intent } = await pay(b.id, e2);
    expect(intent.creditMinor).toBe(1500n);
    expect(await held(m, e2)).toBe(intent.amountMinor + 1500n);
    expect(await credit(m, b.id)).toBe(0n);
    // Cancelled: the card part goes back to the card, the credit back to credit.
    await cancelByCustomer(db(), b.id, e2, null);
    expect(await credit(m, b.id)).toBeGreaterThan(0n);
    expect(await held(m, e2)).toBe(0n);
    await books(m);
  });

  it('credit spent meanwhile: the card payment is refunded instead of funding the errand', async () => {
    await program();
    const m = await market('NG');
    const a = await makeUser('NG', 'Ada');
    const b = await makeUser('NG', 'Ben');
    const r = await runner();
    await claimReferral(db(), b.id, (await myReferrals(db(), a.id)).code);
    const e1 = await accepted(b.id, r.id);
    await pay(b.id, e1);
    await finish(r.id, b.id, e1);
    await settleReferrals(db(), e1);
    const e2 = await accepted(b.id, r.id);
    const { intent } = await beginFunding(db(), { customerId: b.id, errandId: e2, provider: 'sandbox-pay' });
    expect(intent.creditMinor).toBe(1500n);
    // Spend it elsewhere first (another checkout that completes).
    await db().update(paymentIntents).set({ status: 'failed' }).where(eq(paymentIntents.id, intent.id));
    const e3 = await accepted(b.id, r.id);
    expect((await pay(b.id, e3)).intent.creditMinor).toBe(1500n);
    await db().execute(`update payment_intents set status = 'pending' where id = '${intent.id}'`);
    const out = await asSystem(db(), 'late', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: 'x', amount: { amountMinor: intent.amountMinor, currency: intent.currency } }));
    expect(out.funded).toBeNull();
    expect(out.refundIds).toHaveLength(1);
    expect(await db().select({ reasonCode: refunds.reasonCode, amountMinor: refunds.amountMinor }).from(refunds).where(eq(refunds.id, out.refundIds[0]!)))
      .toEqual([{ reasonCode: 'discount_unavailable', amountMinor: intent.amountMinor }]);
    expect((await db().select({ status: errands.status }).from(errands).where(eq(errands.id, e2)))[0]!.status).toBe('offer_accepted');
    await books(m);
  });

  it('a Runner who invites a Runner gets a bonus paid out with their earnings, tied to the new Runner’s errand', async () => {
    await program();
    const m = await market('NG');
    const r1 = await runner('Rex');
    const r2 = await runner('Rae');
    const c = await makeUser('NG', 'Cora');
    await claimReferral(db(), r2.id, (await myReferrals(db(), r1.id)).code);
    const e = await accepted(c.id, r2.id);
    await pay(c.id, e);
    await finish(r2.id, c.id, e);
    const rewards = await settleReferrals(db(), e);
    expect(rewards).toEqual([{ userId: r1.id, marketId: m.id, amountMinor: 5000n, kind: 'bonus', reason: 'runner' }]);
    const transfers = new SandboxTransfers();
    const ctx: ProviderContext = { market: { id: m.id, code: 'NG', currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
    const { recipientRef } = await transfers.registerRecipient(ctx, { accountNumber: '0123456789' });
    await saveBankAccount(db(), { userId: r1.id, marketId: m.id, bankCode: 'SBX001', bankName: 'Sandbox Bank A', branchCode: null, accountNumber: '0123456789', accountName: 'REX', nameVerified: true, recipientRef });
    const p = await payRunnerNow(db(), r1.id, { id: m.id, currency: m.currencyCode }, transfers, ctx);
    expect(p?.status).toBe('paid');
    expect(await db().select({ errandId: payoutItems.errandId, amountMinor: payoutItems.amountMinor }).from(payoutItems).where(eq(payoutItems.payoutId, p!.id))).toEqual([{ errandId: e, amountMinor: 5000n }]);
    // The other Runner's errand isn't marked paid out by Rex's payout.
    expect((await db().select({ status: errands.status }).from(errands).where(eq(errands.id, e)))[0]!.status).toBe('confirmed');
    await books(m);
  });

  it('only new people can claim, within the window, while the program is on', async () => {
    await program();
    const a = await makeUser('NG', 'Ada');
    const old = await makeUser('NG', 'Old');
    const aCode = (await myReferrals(db(), a.id)).code;
    await db().update(users).set({ createdAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(users.id, old.id));
    await expect(claimReferral(db(), old.id, aCode)).rejects.toThrow(new ReferralError('too_late'));
    const paid = await makeUser('NG', 'Paid');
    const r = await runner();
    await pay(paid.id, await accepted(paid.id, r.id));
    await expect(claimReferral(db(), paid.id, aCode)).rejects.toThrow(new ReferralError('not_new'));
    const x = await makeUser('NG', 'X');
    await expect(claimReferral(db(), x.id, 'ZZZZZZZZ')).rejects.toThrow(new ReferralError('unknown_code'));
    const vc = await makeUser('VC', 'Vic');
    await expect(claimReferral(db(), vc.id, aCode)).rejects.toThrow(ReferralError);
    await expectDbError(asSystem(db(), 't', (tx) => tx.insert(referrals).values({ id: crypto.randomUUID(), marketId: (a as { marketId?: string }).marketId ?? '00000000-0000-0000-0000-000000000000', referrerId: a.id, referredId: a.id })), /referrals_not_self|foreign key/);
  });
});
