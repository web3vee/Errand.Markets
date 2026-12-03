import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asSystem, asUser } from '../../db/client';
import { errands, payoutAccounts, payoutBatches, payoutItems, payouts, runnerProfiles, serviceAreas } from '../../db/schema';
import { decryptField } from '@/lib/field-crypto';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { completeErrand, confirmErrand, startErrand } from '@/modules/errands/fulfilment';
import { balanceOf, trialBalance } from '@/modules/payments/ledger';
import {
  activeAccount, applyPayoutOutcome, approveBatch, batchDue, cancelBatch, createDraftBatch, earningsFor, exportBatch, markBatchLine, markBatchSubmitted,
  payRunnerNow, saveBankAccount,
} from '@/modules/payments/payouts';
import { storeImage } from '@/modules/media/service';
import { BankBatchPayouts } from '@/providers/payouts/bank-batch';
import { SandboxTransfers } from '@/providers/payouts/sandbox';
import { LocalObjectStore } from '@/providers/storage/local';
import type { ProviderContext } from '@/providers/types';
import { fund } from './pay-helpers';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

type Code = 'NG' | 'VC';
const dir = `/tmp/claude-0/em-test-payouts-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });
const transfers = new SandboxTransfers();
const bankFile = new BankBatchPayouts(true);
const ctxFor = async (code: Code): Promise<ProviderContext> => {
  const m = await market(code);
  return { market: { id: m.id, code, currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
};
const mk = async (code: Code) => { const m = await market(code); return { id: m.id, currency: m.currencyCode }; };

async function runner(code: Code, name = 'Rita') {
  const u = await makeUser(code, name);
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [a!.id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
/** A confirmed errand: Runner earns `priceMinor`. */
async function confirmedErrand(code: Code, r: { id: string }, priceMinor = 10000n) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  const c = await makeUser(code, 'Cora');
  const { errandId } = await createErrand(db(), {
    customerId: c.id, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'Box', priceMinor, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: a!.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  });
  await acceptErrand(db(), r.id, errandId, priceMinor);
  await fund(c.id, errandId);
  await startErrand(db(), r.id, errandId);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  const proof = (await storeImage(db(), store, { ownerId: r.id, marketId: m.id, marketCode: code, kind: 'proof', bytes: new Uint8Array(png) })).id;
  await completeErrand(db(), r.id, errandId, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });
  await confirmErrand(db(), c.id, errandId);
  return errandId;
}
async function ngAccount(userId: string, accountNumber = '0123456789') {
  const m = await mk('NG');
  const { recipientRef } = await transfers.registerRecipient(await ctxFor('NG'), { accountNumber });
  return saveBankAccount(db(), { userId, marketId: m.id, bankCode: 'SBX001', bankName: 'Sandbox Bank A', branchCode: null, accountNumber, accountName: 'ADA OBI', nameVerified: true, recipientRef });
}
async function vcAccount(userId: string, accountNumber: string) {
  return saveBankAccount(db(), { userId, marketId: (await mk('VC')).id, bankCode: null, bankName: 'Test Bank SVG', branchCode: '0042', accountNumber, accountName: 'Kim Runner', nameVerified: false, recipientRef: null });
}
const payable = async (code: Code, runnerId: string) => { const m = await mk(code); return balanceOf(db(), { marketId: m.id, currency: m.currency, purpose: 'runner_payable', owner: { type: 'user', id: runnerId } }); };
const books = async (code: Code) => { const m = await mk(code); expect(await trialBalance(db(), m.id, m.currency)).toBe(0n); };
const statusOf = async (id: string) => (await db().select({ s: errands.status }).from(errands).where(eq(errands.id, id)))[0]!.s;

describe('bank accounts', () => {
  it('numbers are encrypted at rest; only the last 4 digits are readable; clients have no access', async () => {
    const r = await runner('NG');
    await ngAccount(r.id, '0123456789');
    const [row] = await db().select().from(payoutAccounts).where(eq(payoutAccounts.userId, r.id));
    expect(row!.accountNumberEnc).not.toContain('0123456789');
    expect(decryptField(row!.accountNumberEnc)).toBe('0123456789');
    expect((await activeAccount(db(), r.id))?.last4).toBe('6789');
    await expectDbError(asUser(db(), r.claims, (tx) => tx.select().from(payoutAccounts)), /permission denied/);
    // Replacing keeps one active account.
    await ngAccount(r.id, '0123450000');
    expect((await activeAccount(db(), r.id))?.last4).toBe('0000');
    await expect(saveBankAccount(db(), { userId: r.id, marketId: (await mk('NG')).id, bankCode: null, bankName: 'x', branchCode: null, accountNumber: '12ab', accountName: 'x', nameVerified: false, recipientRef: null }))
      .rejects.toMatchObject({ code: 'invalid_account_number' });
  });
});

describe('Nigeria: automated payouts on confirmation', () => {
  it('pays everything owed in one transfer; errands become paid_out; books balance', async () => {
    const r = await runner('NG');
    const e1 = await confirmedErrand('NG', r, 10000n);
    // No account yet: nothing happens, money waits.
    expect(await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG'))).toBeNull();
    const e2 = await confirmedErrand('NG', r, 5000n);
    expect(await payable('NG', r.id)).toBe(15000n);
    await ngAccount(r.id);
    const p = await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG'));
    expect(p?.status).toBe('paid');
    const [row] = await db().select().from(payouts).where(eq(payouts.id, p!.id));
    expect(row!.amountMinor).toBe(15000n);
    expect((await db().select().from(payoutItems).where(eq(payoutItems.payoutId, p!.id))).length).toBe(2);
    expect(await payable('NG', r.id)).toBe(0n);
    expect([await statusOf(e1), await statusOf(e2)]).toEqual(['paid_out', 'paid_out']);
    // Nothing left: calling again does nothing.
    expect(await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG'))).toBeNull();
    const e = await earningsFor(db(), r.id, await mk('NG'));
    expect([e.availableMinor, e.inTransitMinor, e.payouts.length]).toEqual([0n, 0n, 1]);
    await books('NG');
  });
  it('a failed transfer puts the money back; the next account gets it', async () => {
    const r = await runner('NG');
    const e1 = await confirmedErrand('NG', r);
    await ngAccount(r.id, '1111110000'); // sandbox declines accounts ending 0000
    expect((await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG')))?.status).toBe('failed');
    expect(await payable('NG', r.id)).toBe(10000n);
    expect(await statusOf(e1)).toBe('confirmed');
    await ngAccount(r.id, '2222221234');
    expect((await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG')))?.status).toBe('paid');
    expect(await statusOf(e1)).toBe('paid_out');
    await books('NG');
  });
  it('webhook outcomes are idempotent; a reversal puts the money back', async () => {
    const r = await runner('NG');
    await confirmedErrand('NG', r);
    await ngAccount(r.id);
    const slow = { ...transfers, key: 'sandbox-transfers', sandbox: true, mode: 'automated' as const, listBanks: transfers.listBanks, initiate: async () => ({ providerRef: 'trf-1', status: 'processing' as const }) };
    const p = await payRunnerNow(db(), r.id, await mk('NG'), slow, await ctxFor('NG'));
    expect(p?.status).toBe('processing');
    expect(await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG'))).toBeNull(); // one in flight per Runner
    expect((await earningsFor(db(), r.id, await mk('NG'))).inTransitMinor).toBe(10000n);
    await asSystem(db(), 't', (tx) => applyPayoutOutcome(tx, { payoutId: p!.id, outcome: 'paid', providerRef: 'trf-1' }));
    const again = await asSystem(db(), 't', (tx) => applyPayoutOutcome(tx, { payoutId: p!.id, outcome: 'paid', providerRef: 'trf-1' }));
    expect(again.changed).toBe(false);
    await expect(asSystem(db(), 't', (tx) => applyPayoutOutcome(tx, { payoutId: p!.id, outcome: 'failed' }))).rejects.toMatchObject({ code: 'already_paid' });
    await asSystem(db(), 't', (tx) => applyPayoutOutcome(tx, { payoutId: p!.id, outcome: 'reversed', reason: 'bank_returned' }));
    expect(await payable('NG', r.id)).toBe(10000n);
    await books('NG');
  });
  it('Runners see only their own payouts', async () => {
    const r = await runner('NG');
    await confirmedErrand('NG', r);
    await ngAccount(r.id);
    await payRunnerNow(db(), r.id, await mk('NG'), transfers, await ctxFor('NG'));
    const other = await runner('NG', 'Other');
    expect((await asUser(db(), r.claims, (tx) => tx.select().from(payouts))).length).toBe(1);
    expect(await asUser(db(), other.claims, (tx) => tx.select().from(payouts).where(eq(payouts.runnerId, r.id)))).toEqual([]);
  });
});

describe('Saint Vincent: twice-weekly bank batches with four-eyes approval', () => {
  it('draft → two different approvers → file → submitted → lines paid/failed', async () => {
    const r1 = await runner('VC', 'Kim'); const r2 = await runner('VC', 'Lee');
    const e1 = await confirmedErrand('VC', r1, 4000n);
    await confirmedErrand('VC', r2, 2500n);
    await vcAccount(r1.id, '100200300');
    await vcAccount(r2.id, '400500600');
    const creator = await makeAdmin('VC', ['finance']);
    const b = await createDraftBatch(db(), await mk('VC'), creator.id);
    expect(b).toBeTruthy();
    const vcScope = [(await market('VC')).id];
    // The batch includes both Runners (maybe others from earlier tests too): check ours.
    const lines = await db().select().from(payouts).where(eq(payouts.batchId, b!.batchId));
    expect(lines.filter((l) => l.runnerId === r1.id || l.runnerId === r2.id).map((l) => l.amountMinor).sort()).toEqual([2500n, 4000n]);
    expect(await payable('VC', r1.id)).toBe(0n);

    const a1 = await makeAdmin('VC', ['finance']); const a2 = await makeAdmin('VC', ['finance']);
    const ngFinance = await makeAdmin('NG', ['finance']);
    // A hand-made batch carries its creator's approval: the creator can't approve again; one other person completes it.
    await expect(approveBatch(db(), { adminId: creator.id, scope: vcScope, batchId: b!.batchId })).rejects.toMatchObject({ code: 'same_approver' });
    await expect(approveBatch(db(), { adminId: ngFinance.id, scope: [(await market('NG')).id], batchId: b!.batchId })).rejects.toMatchObject({ code: 'out_of_scope' });
    await expect(exportBatch(db(), { adminId: a1.id, scope: vcScope, batchId: b!.batchId }, bankFile, await ctxFor('VC'), store)).rejects.toMatchObject({ code: 'wrong_status' });
    expect((await approveBatch(db(), { adminId: a1.id, scope: vcScope, batchId: b!.batchId })).approved).toBe(true);
    await expect(approveBatch(db(), { adminId: a2.id, scope: vcScope, batchId: b!.batchId })).rejects.toMatchObject({ code: 'wrong_status' });

    const file = await exportBatch(db(), { adminId: a1.id, scope: vcScope, batchId: b!.batchId }, bankFile, await ctxFor('VC'), store);
    const text = new TextDecoder().decode((await store.get(file.path))!.bytes);
    expect(text.split('\r\n')[0]).toBe('reference,beneficiary_name,bank_name,bank_code,branch_code,account_number,amount,currency');
    expect(text).toContain('100200300');
    expect(text).toContain(',40.00,XCD');
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    await markBatchSubmitted(db(), { adminId: a1.id, scope: vcScope, batchId: b!.batchId });

    const mine = lines.filter((l) => l.runnerId === r1.id || l.runnerId === r2.id);
    const l1 = mine.find((l) => l.runnerId === r1.id)!; const l2 = mine.find((l) => l.runnerId === r2.id)!;
    await markBatchLine(db(), { adminId: a1.id, scope: vcScope, payoutId: l1.id, outcome: 'paid', reason: null });
    await markBatchLine(db(), { adminId: a1.id, scope: vcScope, payoutId: l2.id, outcome: 'failed', reason: 'account closed' });
    for (const l of lines.filter((x) => x.id !== l1.id && x.id !== l2.id)) await markBatchLine(db(), { adminId: a1.id, scope: vcScope, payoutId: l.id, outcome: 'paid', reason: null });
    expect((await db().select().from(payoutBatches).where(eq(payoutBatches.id, b!.batchId)))[0]!.status).toBe('partially_settled');
    expect(await statusOf(e1)).toBe('paid_out');
    expect(await payable('VC', r2.id)).toBe(2500n); // failed line is owed again (next batch)
    await books('VC');
  });
  it('cancelling a batch gives everyone their balance back', async () => {
    const r = await runner('VC', 'Max');
    await confirmedErrand('VC', r, 3000n);
    await vcAccount(r.id, '700800900');
    const b = await createDraftBatch(db(), await mk('VC'), null); // scheduled: needs two approvers
    const admin = await makeAdmin('VC', ['finance']);
    expect((await approveBatch(db(), { adminId: admin.id, scope: 'all', batchId: b!.batchId })).approved).toBe(false);
    await expect(approveBatch(db(), { adminId: admin.id, scope: 'all', batchId: b!.batchId })).rejects.toMatchObject({ code: 'same_approver' });
    await cancelBatch(db(), { adminId: admin.id, scope: 'all', batchId: b!.batchId });
    expect(await payable('VC', r.id)).toBe(3000n);
    expect((await db().select().from(payoutBatches).where(eq(payoutBatches.id, b!.batchId)))[0]!.status).toBe('cancelled');
    await books('VC');
  });
  it('the database enforces four-eyes and own-account payouts', async () => {
    const r = await runner('VC', 'Zed');
    const other = await runner('VC', 'Yan');
    await vcAccount(other.id, '111222333');
    const [otherAcc] = await db().select().from(payoutAccounts).where(and(eq(payoutAccounts.userId, other.id), eq(payoutAccounts.status, 'active')));
    const m = await mk('VC');
    await expectDbError(db().insert(payouts).values({ id: randomUUID(), marketId: m.id, runnerId: r.id, payoutAccountId: otherAcc!.id, amountMinor: 1n, currency: 'XCD', provider: 'bank_batch' }), /own account/);
    const a = await makeAdmin('VC', ['finance']);
    const id = randomUUID();
    await db().insert(payoutBatches).values({ id, marketId: m.id, currency: 'XCD', exportFormat: 'generic_csv_v1' });
    await expectDbError(db().update(payoutBatches).set({ status: 'approved', approvedBy: a.id }).where(eq(payoutBatches.id, id)), /four_eyes/);
    await expectDbError(db().update(payoutBatches).set({ approvedBy: a.id, secondApprovedBy: a.id }).where(eq(payoutBatches.id, id)), /four_eyes/);
  });
  it('schedule: Monday and Thursday from 09:00 market time, once a day', async () => {
    const m = await market('VC');
    const fresh = { id: randomUUID(), timezone: m.timezone }; // a market id with no batches
    await db().execute(sql`select 1`);
    expect(await batchDue(db(), fresh, new Date('2026-11-30T14:00:00Z'))).toBe(true); // Mon 10:00 in St Vincent (UTC−4)
    expect(await batchDue(db(), fresh, new Date('2026-11-30T12:00:00Z'))).toBe(false); // Mon 08:00
    expect(await batchDue(db(), fresh, new Date('2026-12-01T14:00:00Z'))).toBe(false); // Tue
    expect(await batchDue(db(), fresh, new Date('2026-12-03T14:00:00Z'))).toBe(true); // Thu
  });
  it('schedule: a market can set its own days and hour (market config)', async () => {
    const own = { id: randomUUID(), timezone: 'Africa/Dakar', payoutBatchSchedule: { weekdays: [2, 5], hour: 14 } }; // Tue + Fri from 14:00, UTC+0
    expect(await batchDue(db(), own, new Date('2026-12-01T14:30:00Z'))).toBe(true);  // Tue 14:30
    expect(await batchDue(db(), own, new Date('2026-12-01T13:30:00Z'))).toBe(false); // Tue 13:30
    expect(await batchDue(db(), own, new Date('2026-11-30T15:00:00Z'))).toBe(false); // Mon (the default day) is not used
    expect(await batchDue(db(), own, new Date('2026-12-04T16:00:00Z'))).toBe(true);  // Fri
  });
});
