import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asSystem, asUser } from '../../db/client';
import { errands, ledgerEntries, ledgerTransactions, marketFeeSchedules, paymentIntents, providerWebhookEvents, refunds, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand, type CreateErrandInput } from '@/modules/errands/service';
import { cancelByCustomer, completeErrand, confirmErrand, raiseDispute, resolveDispute, startErrand, withdrawByRunner } from '@/modules/errands/fulfilment';
import { balanceOf, trialBalance } from '@/modules/payments/ledger';
import {
  applyPaymentSucceeded, attachCheckout, beginFunding, executeRefund, ingestPaymentWebhook, markManualRefundDone, paymentsForErrand,
  refundsNeedingAttention, reopenRefund,
} from '@/modules/payments/service';
import { storeImage } from '@/modules/media/service';
import { SANDBOX_PAYMENT_SIGNATURE_HEADER, SandboxPayments, signSandboxPayment } from '@/providers/payments/sandbox';
import { LocalObjectStore } from '@/providers/storage/local';
import type { PaymentProvider, ProviderContext } from '@/providers/types';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

type Code = 'NG' | 'VC';
const dir = `/tmp/claude-0/em-test-pay-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });
const SECRET = 'test-sandbox-secret';
const sandbox = new SandboxPayments({ secret: SECRET, checkoutUrl: (i) => `/pay/sandbox?i=${i}` });
const ctxFor = async (code: Code): Promise<ProviderContext> => {
  const m = await market(code);
  return { market: { id: m.id, code, currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: 'UTC', locale: 'en' }, mode: 'sandbox' };
};

async function verifiedRunner(code: Code) {
  const u = await makeUser(code, 'Rita');
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [a!.id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
async function accepted(code: Code, over: Partial<CreateErrandInput> = {}) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  const customer = await makeUser(code, 'Cora');
  const runner = await verifiedRunner(code);
  const { errandId } = await createErrand(db(), {
    customerId: customer.id, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'Box', priceMinor: 10000n, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: a!.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: null, contactPhoneE164: null, instructions: null }],
    ...over,
  });
  await acceptErrand(db(), runner.id, errandId, over.priceMinor ?? 10000n);
  return { customer, runner, errandId, marketId: m.id, currency: m.currencyCode };
}
/** Customer starts checkout; the sandbox "provider" then delivers a signed webhook. */
async function payViaWebhook(code: Code, customerId: string, errandId: string, opts: { amount?: bigint; eventId?: string } = {}) {
  const { intent } = await beginFunding(db(), { customerId, errandId, provider: 'sandbox-pay' });
  const out = await sandbox.createCheckout(await ctxFor(code), { intentId: intent.id });
  await attachCheckout(db(), intent.id, out);
  const raw = JSON.stringify({ type: 'payment.succeeded', eventId: opts.eventId ?? `evt-${randomUUID()}`, intentId: intent.id, amountMinor: (opts.amount ?? intent.amountMinor).toString(), currency: intent.currency });
  const verified = await sandbox.verifyWebhook({ rawBody: raw, headers: new Headers({ [SANDBOX_PAYMENT_SIGNATURE_HEADER]: signSandboxPayment(SECRET, raw) }) });
  if (!verified.valid) throw new Error('signature');
  const r = await ingestPaymentWebhook(db(), { providerKey: 'sandbox-pay', marketId: intent.marketId, verified, rawPayload: JSON.parse(raw) });
  return { intent, raw, verified, r };
}
async function proof(ownerId: string, code: Code, kind: 'proof' | 'receipt' = 'proof') {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  return (await storeImage(db(), store, { ownerId, marketId: (await market(code)).id, marketCode: code, kind, bytes: new Uint8Array(png) })).id;
}
const escrow = (e: { errandId: string; marketId: string; currency: string }) =>
  balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'customer_escrow', owner: { type: 'errand', id: e.errandId } });
const payable = (e: { marketId: string; currency: string }, runnerId: string) =>
  balanceOf(db(), { marketId: e.marketId, currency: e.currency, purpose: 'runner_payable', owner: { type: 'user', id: runnerId } });
async function books(e: { marketId: string; currency: string }) {
  expect(await trialBalance(db(), e.marketId, e.currency)).toBe(0n);
}
async function sendAll(code: Code, errandId: string) {
  const rs = await db().select().from(refunds).where(and(eq(refunds.errandId, errandId), eq(refunds.status, 'requested')));
  for (const r of rs) await executeRefund(db(), r.id, sandbox, await ctxFor(code));
}

describe('ledger rules enforced by Postgres', () => {
  it('rejects unbalanced transactions, mixed currencies and edits', async () => {
    const m = await market('NG');
    const mk = (purpose: string, key: string, type: string, currency = 'NGN') => db().execute(sql`insert into ledger_accounts (market_id, currency, type, purpose, owner_type, owner_key)
      values (${m.id}, ${currency}, ${type}::ledger_account_type, ${purpose}, 'provider', ${key}) returning id`) as unknown as Promise<[{ id: string }]>;
    const [a] = await mk('provider_clearing', `t-${randomUUID()}`, 'asset');
    const [b] = await mk('provider_fees', `t-${randomUUID()}`, 'expense');
    const [usd] = await mk('provider_fees', `t-${randomUUID()}`, 'expense', 'USD');
    const txn = (id: string) => ({ id, marketId: m.id, currency: 'NGN', kind: 'test', idempotencyKey: `test:${id}` });
    await expectDbError(db().transaction(async (tx) => {
      const id = randomUUID();
      await tx.insert(ledgerTransactions).values(txn(id));
      await tx.insert(ledgerEntries).values([{ transactionId: id, accountId: a!.id, side: 'debit', amountMinor: 100n, currency: 'NGN' }, { transactionId: id, accountId: b!.id, side: 'credit', amountMinor: 99n, currency: 'NGN' }]);
    }), /unbalanced/);
    await expectDbError(db().transaction(async (tx) => { await tx.insert(ledgerTransactions).values(txn(randomUUID())); }), /unbalanced/);
    await expectDbError(db().transaction(async (tx) => {
      const id = randomUUID();
      await tx.insert(ledgerTransactions).values(txn(id));
      await tx.insert(ledgerEntries).values([{ transactionId: id, accountId: a!.id, side: 'debit', amountMinor: 100n, currency: 'NGN' }, { transactionId: id, accountId: usd!.id, side: 'credit', amountMinor: 100n, currency: 'USD' }]);
    }), /no FX/);
    await expectDbError(db().transaction(async (tx) => {
      const id = randomUUID();
      await tx.insert(ledgerTransactions).values(txn(id));
      await tx.insert(ledgerEntries).values([{ transactionId: id, accountId: a!.id, side: 'debit', amountMinor: 0n, currency: 'NGN' }, { transactionId: id, accountId: b!.id, side: 'credit', amountMinor: 0n, currency: 'NGN' }]);
    }), /amount_positive/);
    const ok = randomUUID();
    await db().transaction(async (tx) => {
      await tx.insert(ledgerTransactions).values(txn(ok));
      await tx.insert(ledgerEntries).values([{ transactionId: ok, accountId: a!.id, side: 'debit', amountMinor: 100n, currency: 'NGN' }, { transactionId: ok, accountId: b!.id, side: 'credit', amountMinor: 100n, currency: 'NGN' }]);
    });
    await expectDbError(db().update(ledgerEntries).set({ amountMinor: 1n }).where(eq(ledgerEntries.transactionId, ok)), /append-only/);
    await expectDbError(db().delete(ledgerTransactions).where(eq(ledgerTransactions.id, ok)), /append-only/);
  });
  it('clients have no access to the ledger', async () => {
    const u = await makeUser('NG');
    await expectDbError(asUser(db(), u.claims, (tx) => tx.select().from(ledgerEntries).limit(1)), /permission denied/);
    await expectDbError(asUser(db(), u.claims, (tx) => tx.execute(sql`select * from ledger_balances limit 1`)), /permission denied/);
  });
});

describe.each(['NG', 'VC'] as const)('money flows — %s', (code) => {
  it('happy path: pay → confirm → Runner payable = price, platform keeps the 5% fee, escrow ends at 0', async () => {
    const e = await accepted(code);
    const { r } = await payViaWebhook(code, e.customer.id, e.errandId);
    expect(r.results[0]!.funded?.errandId).toBe(e.errandId);
    expect(await escrow(e)).toBe(10500n); // 100.00 + 5%
    await startErrand(db(), e.runner.id, e.errandId);
    await completeErrand(db(), e.runner.id, e.errandId, { proofMediaIds: [await proof(e.runner.id, code)], receiptMediaIds: [], itemActualMinor: null });
    const c = await confirmErrand(db(), e.customer.id, e.errandId);
    expect(c.refundIds).toEqual([]);
    expect(await escrow(e)).toBe(0n);
    expect(await payable(e, e.runner.id)).toBe(10000n);
    const kinds = (await db().select({ k: ledgerTransactions.kind }).from(ledgerTransactions).where(eq(ledgerTransactions.errandId, e.errandId))).map((x) => x.k);
    expect(kinds).toEqual(['escrow_funded', 'escrow_released']);
    await books(e);
  });

  it('shopping with a cheaper receipt: Runner reimbursed what they spent, unspent item money refunded', async () => {
    const e = await accepted(code, { categoryKey: 'shopping', requiresPurchase: true, items: [{ name: 'Rice', qty: 2, estUnitPriceMinor: 2000n }] });
    await payViaWebhook(code, e.customer.id, e.errandId);
    expect(await escrow(e)).toBe(10500n + 4000n);
    await startErrand(db(), e.runner.id, e.errandId);
    await completeErrand(db(), e.runner.id, e.errandId, { proofMediaIds: [await proof(e.runner.id, code)], receiptMediaIds: [await proof(e.runner.id, code, 'receipt')], itemActualMinor: 3500n });
    const c = await confirmErrand(db(), e.customer.id, e.errandId);
    expect(c.refundIds).toHaveLength(1);
    expect(await payable(e, e.runner.id)).toBe(10000n + 3500n);
    await sendAll(code, e.errandId);
    const [ref] = await db().select().from(refunds).where(eq(refunds.errandId, e.errandId));
    expect(ref!.amountMinor).toBe(500n);
    expect(ref!.status).toBe('succeeded');
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });

  it('a replayed webhook is a no-op', async () => {
    const e = await accepted(code);
    const { verified, raw, intent } = await payViaWebhook(code, e.customer.id, e.errandId);
    const again = await ingestPaymentWebhook(db(), { providerKey: 'sandbox-pay', marketId: intent.marketId, verified, rawPayload: JSON.parse(raw) });
    expect(again.outcome).toBe('duplicate');
    // Even a fresh event id for the same payment doesn't double-post.
    await asSystem(db(), 't', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: 'x', amount: { amountMinor: intent.amountMinor, currency: intent.currency } }));
    expect((await db().select().from(ledgerTransactions).where(eq(ledgerTransactions.errandId, e.errandId)))).toHaveLength(1);
    expect(await escrow(e)).toBe(10500n);
    const [ev] = await db().select().from(providerWebhookEvents).where(eq(providerWebhookEvents.eventId, verified.eventId));
    expect(ev!.status).toBe('processed');
    expect(JSON.stringify(ev!.payload)).not.toMatch(/phone|email/);
  });
});

describe('payments that arrive wrong or late are refunded, never kept', () => {
  it('wrong amount: held, errand not funded, full refund', async () => {
    const e = await accepted('NG');
    const { r } = await payViaWebhook('NG', e.customer.id, e.errandId, { amount: 9000n });
    expect(r.results[0]!.funded).toBeNull();
    expect(r.results[0]!.refundIds).toHaveLength(1);
    expect((await db().select().from(errands).where(eq(errands.id, e.errandId)))[0]!.status).toBe('offer_accepted');
    await sendAll('NG', e.errandId);
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });
  it('late: the Runner backed out while the customer was paying', async () => {
    const e = await accepted('VC');
    const { intent } = await beginFunding(db(), { customerId: e.customer.id, errandId: e.errandId, provider: 'sandbox-pay' });
    await withdrawByRunner(db(), e.runner.id, e.errandId);
    const r = await asSystem(db(), 't', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: 'p', amount: { amountMinor: intent.amountMinor, currency: intent.currency } }));
    expect(r.funded).toBeNull();
    await sendAll('VC', e.errandId);
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });
  it('the payer is the only one who can start checkout, and only once paid is it final', async () => {
    const e = await accepted('NG');
    await expect(beginFunding(db(), { customerId: e.runner.id, errandId: e.errandId, provider: 'sandbox-pay' })).rejects.toMatchObject({ code: 'not_found' });
    const first = await beginFunding(db(), { customerId: e.customer.id, errandId: e.errandId, provider: 'sandbox-pay' });
    await attachCheckout(db(), first.intent.id, { providerRef: 'r', checkoutUrl: '/x' });
    const second = await beginFunding(db(), { customerId: e.customer.id, errandId: e.errandId, provider: 'sandbox-pay' });
    expect(second.reuse).toBe(true);
    expect(second.intent.id).toBe(first.intent.id);
    await payViaWebhook('NG', e.customer.id, e.errandId).catch(() => {}); // reuses the same intent
    await expect(beginFunding(db(), { customerId: e.customer.id, errandId: e.errandId, provider: 'sandbox-pay' })).rejects.toMatchObject({ code: expect.stringMatching(/already_paid|wrong_status/) });
    await expectDbError(db().update(paymentIntents).set({ status: 'failed' }).where(eq(paymentIntents.id, first.intent.id)), /succeeded payment is final/);
    // RLS: the payer sees their payment; the Runner doesn't.
    expect((await paymentsForErrand(db(), e.customer.claims, e.errandId)).intents.length).toBeGreaterThan(0);
    expect((await paymentsForErrand(db(), e.runner.claims, e.errandId)).intents).toEqual([]);
  });
});

describe('cancelling after payment (Q5)', () => {
  it('with no fee configured: full refund, then the errand becomes refunded', async () => {
    const e = await accepted('NG');
    await payViaWebhook('NG', e.customer.id, e.errandId);
    const c = await cancelByCustomer(db(), e.customer.id, e.errandId, null);
    expect(c.feeMinor).toBe(0n);
    await sendAll('NG', e.errandId);
    expect((await db().select().from(errands).where(eq(errands.id, e.errandId)))[0]!.status).toBe('refunded');
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });
  it('with a fixed fee: the Runner gets the fee, the customer the rest', async () => {
    const m = await market('VC');
    await db().update(marketFeeSchedules).set({ cancellationFeeMinor: 500n }).where(and(eq(marketFeeSchedules.marketId, m.id), sql`effective_to is null`));
    try {
      const e = await accepted('VC');
      await payViaWebhook('VC', e.customer.id, e.errandId);
      await startErrand(db(), e.runner.id, e.errandId);
      const c = await cancelByCustomer(db(), e.customer.id, e.errandId, null);
      expect(c.feeMinor).toBe(500n);
      expect(await payable(e, e.runner.id)).toBe(500n);
      await sendAll('VC', e.errandId);
      const [ref] = await db().select().from(refunds).where(eq(refunds.errandId, e.errandId));
      expect(ref!.amountMinor).toBe(10000n); // 105.00 − 5.00
      expect(await escrow(e)).toBe(0n);
      await books(e);
    } finally {
      await db().update(marketFeeSchedules).set({ cancellationFeeMinor: null }).where(eq(marketFeeSchedules.marketId, m.id));
    }
  });
});

describe('disputes move money', () => {
  it('refund to customer: everything held goes back', async () => {
    const e = await accepted('NG');
    await payViaWebhook('NG', e.customer.id, e.errandId);
    await startErrand(db(), e.runner.id, e.errandId);
    const d = await raiseDispute(db(), e.customer.id, e.errandId, { reasonCode: 'not_done', details: null });
    const admin = await makeAdmin('NG');
    const r = await resolveDispute(db(), { adminId: admin.id, adminScope: 'all', disputeId: d.disputeId, outcome: 'refund_customer', note: null });
    expect(r.refundIds).toHaveLength(1);
    await sendAll('NG', e.errandId);
    expect(await escrow(e)).toBe(0n);
    expect(await payable(e, e.runner.id)).toBe(0n);
    await books(e);
  });
  it('release to Runner: same as confirmation', async () => {
    const e = await accepted('VC');
    await payViaWebhook('VC', e.customer.id, e.errandId);
    const d = await raiseDispute(db(), e.runner.id, e.errandId, { reasonCode: 'unreachable', details: null });
    const admin = await makeAdmin('VC');
    await resolveDispute(db(), { adminId: admin.id, adminScope: 'all', disputeId: d.disputeId, outcome: 'release_runner', note: null });
    expect(await payable(e, e.runner.id)).toBe(10000n);
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });
});

const manualProvider: PaymentProvider = { ...sandbox, key: 'sandbox-pay', sandbox: true, capabilities: { ...sandbox.capabilities, refundsViaApi: false },
  createCheckout: sandbox.createCheckout.bind(sandbox), getPayment: sandbox.getPayment.bind(sandbox), refund: sandbox.refund.bind(sandbox), verifyWebhook: sandbox.verifyWebhook.bind(sandbox) };
const erroringProvider: PaymentProvider = { ...manualProvider, capabilities: sandbox.capabilities, refund: async () => { throw new Error('provider timeout'); } };
/** A paid errand, cancelled by the customer: one refund `requested`. */
async function cancelledPaid(code: Code) {
  const e = await accepted(code);
  await payViaWebhook(code, e.customer.id, e.errandId);
  const c = await cancelByCustomer(db(), e.customer.id, e.errandId, null);
  return { ...e, refundId: c.refundIds[0]! };
}
const refundRow = async (id: string) => (await db().select().from(refunds).where(eq(refunds.id, id)))[0]!;
const listed = async (scope: 'all' | string[], id: string, now?: Date) => (await refundsNeedingAttention(db(), scope, now)).find((r) => r.id === id);

describe('refunds that need finance', () => {
  it('manual_required: listed, out-of-scope refused, needs a reference, then settles the errand', async () => {
    const e = await cancelledPaid('VC');
    expect(await executeRefund(db(), e.refundId, manualProvider, await ctxFor('VC'))).toBe('manual_required');
    const vc = [(await market('VC')).id];
    expect(await listed(vc, e.refundId)).toMatchObject({ attention: 'manual', canRetry: false, canMarkDone: true, customerName: 'Cora', errandTitle: 'Parcel', amountMinor: 10500n }); // price + 5% service fee, all refunded
    expect(await listed([(await market('NG')).id], e.refundId)).toBeUndefined();
    expect(await refundsNeedingAttention(db(), [])).toEqual([]);

    const ngAdmin = await makeAdmin('NG', ['finance']);
    await expect(markManualRefundDone(db(), { adminId: ngAdmin.id, adminScope: [(await market('NG')).id], refundId: e.refundId, reference: 'TRF-1' })).rejects.toMatchObject({ code: 'out_of_scope' });
    const vcAdmin = await makeAdmin('VC', ['finance']);
    await expect(markManualRefundDone(db(), { adminId: vcAdmin.id, adminScope: vc, refundId: e.refundId, reference: '  x ' })).rejects.toMatchObject({ code: 'reference_required' });
    await expect(reopenRefund(db(), { adminId: vcAdmin.id, adminScope: vc, refundId: e.refundId })).rejects.toMatchObject({ code: 'wrong_status' });
    await markManualRefundDone(db(), { adminId: vcAdmin.id, adminScope: vc, refundId: e.refundId, reference: ' SCOTIA-TRF-0042 ', note: 'Paid by bank transfer' });

    expect(await refundRow(e.refundId)).toMatchObject({ status: 'succeeded', manualReference: 'SCOTIA-TRF-0042' });
    expect((await db().select().from(errands).where(eq(errands.id, e.errandId)))[0]!.status).toBe('refunded');
    const [audit] = (await db().execute(sql`select actor_id, data from admin_audit_log where subject_id = ${e.refundId} and action = 'refund.marked_done'`)) as unknown as { actor_id: string; data: Record<string, unknown> }[];
    expect(audit).toMatchObject({ actor_id: vcAdmin.id, data: { from: 'manual_required', reference: 'SCOTIA-TRF-0042', note: 'Paid by bank transfer' } });
    expect(await listed('all', e.refundId)).toBeUndefined();
    await expect(markManualRefundDone(db(), { adminId: vcAdmin.id, adminScope: vc, refundId: e.refundId, reference: 'again' })).rejects.toMatchObject({ code: 'wrong_status' });
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });

  it('erroring and failed refunds can be sent again; the retry goes through', async () => {
    const e = await cancelledPaid('NG');
    const ng = [(await market('NG')).id];
    const admin = await makeAdmin('NG', ['finance']);
    expect(await executeRefund(db(), e.refundId, erroringProvider, await ctxFor('NG'))).toBe('error');
    expect(await listed(ng, e.refundId)).toMatchObject({ attention: 'erroring', canRetry: true, canMarkDone: false, failureReason: expect.stringContaining('provider timeout') });

    // The provider refused it outright (as its refund.failed webhook would record).
    await db().update(refunds).set({ status: 'failed', failureReason: 'card closed' }).where(eq(refunds.id, e.refundId));
    expect(await listed(ng, e.refundId)).toMatchObject({ attention: 'failed', canRetry: true, canMarkDone: true });
    await reopenRefund(db(), { adminId: admin.id, adminScope: ng, refundId: e.refundId });
    expect(await refundRow(e.refundId)).toMatchObject({ status: 'requested', failureReason: null });
    expect(await listed(ng, e.refundId)).toBeUndefined(); // waiting to be sent, nothing wrong yet
    const [audit] = (await db().execute(sql`select data from admin_audit_log where subject_id = ${e.refundId} and action = 'refund.retried'`)) as unknown as { data: Record<string, unknown> }[];
    expect(audit!.data).toMatchObject({ from: 'failed', lastFailure: 'card closed' });

    expect(await executeRefund(db(), e.refundId, sandbox, await ctxFor('NG'))).toBe('succeeded');
    expect((await refundRow(e.refundId)).status).toBe('succeeded');
    await expect(reopenRefund(db(), { adminId: admin.id, adminScope: ng, refundId: e.refundId })).rejects.toMatchObject({ code: 'wrong_status' });
    expect(await escrow(e)).toBe(0n);
    await books(e);
  });

  it('pending: never re-sent; confirmable by hand only once unconfirmed for 24 hours', async () => {
    const e = await cancelledPaid('NG');
    const ng = [(await market('NG')).id];
    const admin = await makeAdmin('NG', ['finance']);
    const sentAt = new Date();
    await db().update(refunds).set({ status: 'pending', providerRef: 'RF_1', updatedAt: sentAt }).where(eq(refunds.id, e.refundId));
    expect(await listed(ng, e.refundId)).toBeUndefined();
    await expect(reopenRefund(db(), { adminId: admin.id, adminScope: ng, refundId: e.refundId })).rejects.toMatchObject({ code: 'wrong_status' });
    await expect(markManualRefundDone(db(), { adminId: admin.id, adminScope: ng, refundId: e.refundId, reference: 'RF_1' })).rejects.toMatchObject({ code: 'wrong_status' });

    const later = new Date(sentAt.getTime() + 25 * 3600_000);
    expect(await listed(ng, e.refundId, later)).toMatchObject({ attention: 'stuck', canRetry: false, canMarkDone: true, providerRef: 'RF_1' });
    await markManualRefundDone(db(), { adminId: admin.id, adminScope: ng, refundId: e.refundId, reference: 'RF_1 (dashboard: paid)' }, later);
    expect(await refundRow(e.refundId)).toMatchObject({ status: 'succeeded', manualReference: 'RF_1 (dashboard: paid)' });
    await books(e);
  });

  it('the database refuses a manual reference on a refund that isn\'t done', async () => {
    const e = await cancelledPaid('VC');
    await expectDbError(db().update(refunds).set({ manualReference: 'TRF-9' }).where(eq(refunds.id, e.refundId)), /refunds_manual_reference_shape/);
  });
});
