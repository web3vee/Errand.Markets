import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asSystem, asUser } from '../../db/client';
import { measure } from '@/modules/alerts/service';
import { businessAccounts, businessInvoiceItems, businessInvoicePayments, businessInvoices, errands, paymentIntents, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { cancelByCustomer, startErrand } from '@/modules/errands/fulfilment';
import { createBusiness, inviteMember, respondToInvite, BusinessError } from '@/modules/business/service';
import { billingDetails, billingFor, businessesForFinance, invoiceDetail, invoicesDueSoon, issueInvoices, listInvoices, markInvoicePaid, newlyOverdue, saveBillingDetails, setBilling } from '@/modules/business/invoicing';
import { chargeErrandToBusiness, chargeTopupToBusiness, chargedToBusiness } from '@/modules/payments/on-account';
import { trialBalance } from '@/modules/payments/ledger';
import { beginFunding, executeRefund, ingestPaymentWebhook, PaymentError, requestTopup } from '@/modules/payments/service';
import { attachInvoiceCheckout, beginInvoicePayment, executeInvoiceRefund, invoicePaymentsToRefund, invoiceRefundsToSend, markInvoicePaymentRefunded, paymentsForInvoice, reopenInvoiceRefund } from '@/modules/payments/invoice-payments';
import { internalChecks } from '@/modules/payments/oversight';
import { SandboxPayments } from '@/providers/payments/sandbox';
import type { PaymentProvider, ProviderContext } from '@/providers/types';
import { firstAreaSlug } from '../fixtures/markets';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

const sandbox = new SandboxPayments({ secret: 's', checkoutUrl: (i) => `/x?i=${i}` });
const DAY = 86_400_000;

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function runner(code: string) {
  const u = await makeUser(code, 'Rita');
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await areaOf(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
/** Kola Foods: Ada (admin), Pat (poster), Val (viewer). */
async function team(code: string) {
  const ada = await makeUser(code, 'Ada');
  const pat = await makeUser(code, 'Pat');
  const val = await makeUser(code, 'Val');
  const { businessId } = await createBusiness(db(), ada.id, ada.marketId, 'Kola Foods');
  for (const [who, role] of [[pat, 'poster'], [val, 'viewer']] as const) {
    const inv = await inviteMember(db(), ada.id, businessId, who.phone, role);
    await respondToInvite(db(), who.id, inv.inviteId, true);
  }
  return { ada, pat, val, businessId };
}
/** A team errand, accepted by a Runner and waiting for payment. */
async function accepted(code: string, who: { id: string; marketId: string }, businessId: string | null, opts: { priceMinor?: bigint; items?: bigint } = {}) {
  const area = await areaOf(code);
  const items = opts.items ? [{ name: 'Printer paper', qty: 1, estUnitPriceMinor: opts.items }] : [];
  const { errandId } = await createErrand(db(), {
    customerId: who.id, marketId: who.marketId, categoryKey: items.length ? 'shopping' : 'delivery', title: 'Office run', description: 'For the team', priceMinor: opts.priceMinor ?? 10000n,
    requiresPurchase: items.length > 0, items, windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true, businessAccountId: businessId,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Reception desk', contactName: null, contactPhoneE164: null, instructions: null }],
  });
  const r = await runner(code);
  await acceptErrand(db(), r.id, errandId, opts.priceMinor ?? 10000n);
  return { errandId, runner: r };
}
const rejects = async (p: Promise<unknown>, cls: typeof PaymentError | typeof BusinessError, code: string) => {
  await expect(p).rejects.toBeInstanceOf(cls);
  await expect(p).rejects.toMatchObject({ code });
};
const statusOf = async (id: string) => (await db().select({ s: errands.status }).from(errands).where(eq(errands.id, id)))[0]!.s;
const ctxFor = async (code: string): Promise<ProviderContext> => {
  const m = await market(code);
  return { market: { id: m.id, code, currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
};

describe.each(['NG', 'VC'] as const)('invoice billing — %s', (code) => {
  it('finance turns it on; posters charge errands to the business, within its credit limit', async () => {
    const m = await market(code);
    const { ada, pat, val, businessId } = await team(code);
    const fin = await makeAdmin(code, ['finance']);
    const pos = { id: businessId, marketId: m.id, currency: m.currencyCode };

    // Card billing (the default): nothing can be charged to the business.
    const a1 = await accepted(code, pat, businessId);
    await rejects(chargeErrandToBusiness(db(), { customerId: pat.id, errandId: a1.errandId }), PaymentError, 'account_not_invoice_billed');

    await rejects(setBilling(db(), { adminId: fin.id, scope: [m.id], businessId, billing: 'invoice', creditLimitMinor: null, termsDays: 14 }), BusinessError, 'invalid_credit_limit');
    await rejects(setBilling(db(), { adminId: fin.id, scope: [m.id], businessId, billing: 'invoice', creditLimitMinor: 50000n, termsDays: 45 }), BusinessError, 'invalid_terms');
    await rejects(setBilling(db(), { adminId: fin.id, scope: [], businessId, billing: 'invoice', creditLimitMinor: 50000n, termsDays: 14 }), BusinessError, 'not_found');
    await setBilling(db(), { adminId: fin.id, scope: [m.id], businessId, billing: 'invoice', creditLimitMinor: 25000n, termsDays: 14 });
    expect(await billingFor(db(), pos)).toMatchObject({ billing: 'invoice', creditLimitMinor: 25000n, termsDays: 14, owedMinor: 0n, overdue: false });
    expect((await businessesForFinance(db(), [m.id])).find((b) => b.id === businessId)).toMatchObject({ billing: 'invoice', owedMinor: 0n });

    // A started card checkout is dropped when the errand is charged to the business instead.
    const { intent: card } = await beginFunding(db(), { customerId: pat.id, errandId: a1.errandId, provider: 'sandbox-pay' });
    await rejects(chargeErrandToBusiness(db(), { customerId: val.id, errandId: a1.errandId }), PaymentError, 'not_found'); // not theirs
    const r1 = await chargeErrandToBusiness(db(), { customerId: pat.id, errandId: a1.errandId });
    expect(r1.funded).toMatchObject({ errandId: a1.errandId });
    expect(await statusOf(a1.errandId)).toBe('funded');
    expect(await chargedToBusiness(db(), a1.errandId)).toBe(true);
    expect((await db().select().from(paymentIntents).where(eq(paymentIntents.id, card.id)))[0]!.status).toBe('expired');
    const owed1 = (await billingFor(db(), pos)).owedMinor;
    expect(owed1).toBeGreaterThan(10000n); // the price plus the service fee, as a card payment would be
    await rejects(chargeErrandToBusiness(db(), { customerId: pat.id, errandId: a1.errandId }), PaymentError, 'already_paid');

    // Over the credit limit: refused (the poster can still pay by card).
    const a2 = await accepted(code, ada, businessId, { priceMinor: 20000n });
    await rejects(chargeErrandToBusiness(db(), { customerId: ada.id, errandId: a2.errandId }), PaymentError, 'account_over_credit');
    // A personal errand can never be charged to a business, even straight in the database.
    const mine = await accepted(code, pat, null);
    await rejects(chargeErrandToBusiness(db(), { customerId: pat.id, errandId: mine.errandId }), PaymentError, 'account_not_invoice_billed');
    await expectDbError(db().insert(paymentIntents).values({ id: crypto.randomUUID(), marketId: m.id, errandId: mine.errandId, customerId: pat.id, purpose: 'escrow_funding',
      provider: `invoice:${businessId}`, amountMinor: 1n, currency: m.currencyCode, quote: {} }), /own business/);
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);
  });

  it('a monthly invoice: charges and top-ups, refunds as credits; overdue stops charging; paid by transfer', async () => {
    const m = await market(code);
    const { ada, pat, businessId } = await team(code);
    const fin = await makeAdmin(code, ['finance']);
    const pos = { id: businessId, marketId: m.id, currency: m.currencyCode };
    await setBilling(db(), { adminId: fin.id, scope: [m.id], businessId, billing: 'invoice', creditLimitMinor: 1_000_000n, termsDays: 7 });

    // 1. A shopping errand charged to the business, with a top-up charged there too.
    const shop = await accepted(code, pat, businessId, { items: 5000n });
    await chargeErrandToBusiness(db(), { customerId: pat.id, errandId: shop.errandId });
    await startErrand(db(), shop.runner.id, shop.errandId);
    const t = await requestTopup(db(), shop.runner.id, shop.errandId, { amountMinor: 1500n, note: null });
    expect((await chargeTopupToBusiness(db(), { customerId: pat.id, topupId: t.topupId })).topup?.amountMinor).toBe(1500n);
    // 2. One charged then cancelled: its refund settles at once, as a credit.
    const gone = await accepted(code, ada, businessId);
    await chargeErrandToBusiness(db(), { customerId: ada.id, errandId: gone.errandId });
    const c = await cancelByCustomer(db(), ada.id, gone.errandId, null);
    for (const id of c.refundIds ?? []) expect(await executeRefund(db(), id, sandbox, await ctxFor(code))).toBe('succeeded');
    expect(await statusOf(gone.errandId)).toBe('refunded');
    const owed = (await billingFor(db(), pos)).owedMinor;
    expect(owed).toBeGreaterThan(0n);

    // Issued from the 1st of next month (market time), once.
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2, 12));
    expect(await issueInvoices(db(), now, [businessId])).toEqual([]); // nothing from before this month
    const [inv] = await issueInvoices(db(), next, [businessId]);
    expect(inv).toMatchObject({ businessId, amountMinor: owed, dueAt: new Date(next.getTime() + 7 * DAY) });
    expect(await issueInvoices(db(), next, [businessId])).toEqual([]);
    const items = await db().select().from(businessInvoiceItems).where(eq(businessInvoiceItems.invoiceId, inv!.invoiceId));
    expect(items.map((i) => i.kind).sort()).toEqual(['escrow_funded', 'escrow_funded', 'refund_settled', 'topup_funded']);
    expect(items.find((i) => i.kind === 'refund_settled')!.amountMinor).toBeLessThan(0n);
    expect(items.reduce((s, i) => s + i.amountMinor, 0n)).toBe(owed);

    // Admins see it with its lines; posters don't. Nothing about it can be changed.
    expect((await listInvoices(db(), ada.claims, businessId)).map((i) => i.number)).toEqual([inv!.number]);
    expect(await listInvoices(db(), pat.claims, businessId)).toEqual([]);
    const detail = await invoiceDetail(db(), ada.claims, inv!.invoiceId);
    expect(detail).toMatchObject({ businessName: 'Kola Foods', lines: expect.arrayContaining([expect.objectContaining({ title: 'Office run', postedBy: 'Pat' })]) });
    expect(await invoiceDetail(db(), pat.claims, inv!.invoiceId)).toBeNull();
    await expectDbError(db().update(businessInvoices).set({ amountMinor: 1n }).where(eq(businessInvoices.id, inv!.invoiceId)), /cannot change/);
    await expectDbError(db().delete(businessInvoiceItems).where(eq(businessInvoiceItems.invoiceId, inv!.invoiceId)), /./);
    await expectDbError(asUser(db(), ada.claims, (tx) => tx.update(businessInvoices).set({ status: 'paid' }).where(eq(businessInvoices.id, inv!.invoiceId))), /permission denied/);

    // A reminder a few days before it's due (27), once; not earlier than that.
    expect((await invoicesDueSoon(db(), next)).filter((x) => x.businessId === businessId)).toHaveLength(0);
    const soon = new Date(next.getTime() + 5 * DAY);
    expect((await invoicesDueSoon(db(), soon)).filter((x) => x.businessId === businessId)).toHaveLength(1);
    expect((await invoicesDueSoon(db(), soon)).filter((x) => x.businessId === businessId)).toHaveLength(0);
    // Bank details for the invoice, set by finance in their markets only.
    await rejects(saveBillingDetails(db(), { adminId: fin.id, scope: [], marketId: m.id, payeeName: 'Errand Markets Ltd', bankDetails: 'Bank A 0123456789' }), BusinessError, 'not_found');
    await rejects(saveBillingDetails(db(), { adminId: fin.id, scope: [m.id], marketId: m.id, payeeName: 'E', bankDetails: 'Bank A 0123456789' }), BusinessError, 'invalid_bank_details');
    await saveBillingDetails(db(), { adminId: fin.id, scope: [m.id], marketId: m.id, payeeName: 'Errand Markets Ltd', bankDetails: 'Bank A\n0123456789' });
    expect(await billingDetails(db(), m.id)).toMatchObject({ payeeName: 'Errand Markets Ltd', bankDetails: 'Bank A\n0123456789' });

    // Overdue: admins are told once, and nothing more can be charged until it's paid.
    const late = new Date(next.getTime() + 8 * DAY);
    expect((await newlyOverdue(db(), late)).filter((x) => x.businessId === businessId)).toHaveLength(1);
    expect((await newlyOverdue(db(), late)).filter((x) => x.businessId === businessId)).toHaveLength(0);
    const blocked = await accepted(code, pat, businessId);
    await rejects(chargeErrandToBusiness(db(), { customerId: pat.id, errandId: blocked.errandId }, late), PaymentError, 'account_overdue');

    await rejects(markInvoicePaid(db(), { adminId: fin.id, scope: [m.id], invoiceId: inv!.invoiceId, reference: 'x' }), BusinessError, 'reference_required');
    await markInvoicePaid(db(), { adminId: fin.id, scope: [m.id], invoiceId: inv!.invoiceId, reference: 'TRF-77812' }, late);
    await rejects(markInvoicePaid(db(), { adminId: fin.id, scope: [m.id], invoiceId: inv!.invoiceId, reference: 'TRF-77812' }), BusinessError, 'already_paid');
    expect(await billingFor(db(), pos, late)).toMatchObject({ owedMinor: 0n, overdue: false });
    expect((await chargeErrandToBusiness(db(), { customerId: pat.id, errandId: blocked.errandId }, late)).funded).toBeTruthy();
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);

    // Switching back to card keeps what's owed on the account; it's invoiced as usual.
    await setBilling(db(), { adminId: fin.id, scope: [m.id], businessId, billing: 'card', creditLimitMinor: null, termsDays: null });
    expect((await db().select().from(businessAccounts).where(eq(businessAccounts.id, businessId)))[0]).toMatchObject({ billing: 'card', creditLimitMinor: null });
    const later = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 2, 12));
    expect((await issueInvoices(db(), later, [businessId]))).toHaveLength(1);
  });
});

describe.each(['NG', 'VC'] as const)('paying an invoice online — %s', (code) => {
  /** An invoice-billed team with one issued invoice for one errand charged to it. */
  async function issued() {
    const m = await market(code);
    const t = await team(code);
    const fin = await makeAdmin(code, ['finance']);
    await setBilling(db(), { adminId: fin.id, scope: [m.id], businessId: t.businessId, billing: 'invoice', creditLimitMinor: 1_000_000n, termsDays: 14 });
    const a = await accepted(code, t.pat, t.businessId);
    await chargeErrandToBusiness(db(), { customerId: t.pat.id, errandId: a.errandId });
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2, 12));
    const [inv] = await issueInvoices(db(), next, [t.businessId]);
    return { m, fin, ...t, inv: inv!, pos: { id: t.businessId, marketId: m.id, currency: m.currencyCode } };
  }
  const webhook = (marketId: string, ev: { type: 'payment.succeeded'; intentId: string; amountMinor: bigint; currency: string; providerRef?: string } | { type: 'payment.failed'; intentId: string }, eventId = `evt-${crypto.randomUUID()}`) =>
    ingestPaymentWebhook(db(), { providerKey: 'sandbox-pay', marketId, rawPayload: {}, verified: { valid: true, eventId, eventType: ev.type, events: [
      ev.type === 'payment.succeeded'
        ? { type: 'payment.succeeded', intentId: ev.intentId, providerRef: ev.providerRef ?? `sandbox-${ev.intentId}`, amount: { amountMinor: ev.amountMinor, currency: ev.currency } }
        : { type: 'payment.failed', intentId: ev.intentId, providerRef: `sandbox-${ev.intentId}`, reason: 'declined' },
    ] } });
  /** The provider's word on a refund, matched as Paystack's would be: by the payment's reference and the refund's id. */
  const refundWebhook = (marketId: string, type: 'refund.succeeded' | 'refund.failed', paymentRef: string, providerRef: string, amount: { amountMinor: bigint; currency: string }) =>
    ingestPaymentWebhook(db(), { providerKey: 'sandbox-pay', marketId, rawPayload: {}, verified: { valid: true, eventId: `evt-${crypto.randomUUID()}`, eventType: type, events: [
      { type, refundId: null, paymentRef, providerRef, amount, ...(type === 'refund.failed' ? { reason: 'declined_by_bank' } : {}) },
    ] } });
  /** A provider whose refunds are confirmed later by webhook, or whose refund call errors. */
  const laterProvider = (behaviour: 'pending' | 'error'): PaymentProvider => Object.assign(Object.create(sandbox) as PaymentProvider, {
    refund: async (_ctx: ProviderContext, i: { refundId: string }) => { if (behaviour === 'error') throw new Error('provider timeout'); return { status: 'pending' as const, providerRef: `rf-${i.refundId}` }; },
  });
  /** An invoice paid by transfer, then online too: that payment is held for a refund. */
  async function paidTwice(opts: { providerRef?: string } = {}) {
    const x = await issued();
    const { payment } = await beginInvoicePayment(db(), { payerId: x.ada.id, invoiceId: x.inv.invoiceId, provider: 'sandbox-pay' });
    await attachInvoiceCheckout(db(), payment.id, { providerRef: opts.providerRef ?? `sandbox-${payment.id}`, checkoutUrl: '/x' });
    await markInvoicePaid(db(), { adminId: x.fin.id, scope: [x.m.id], invoiceId: x.inv.invoiceId, reference: 'TRF-555' });
    const r = await webhook(x.m.id, { type: 'payment.succeeded', intentId: payment.id, amountMinor: x.inv.amountMinor, currency: x.m.currencyCode, providerRef: opts.providerRef });
    return { ...x, payment, r };
  }
  const row = async (id: string) => (await db().select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, id)))[0]!;

  it('an admin pays by card or bank link: the invoice is paid when the provider confirms, once', async () => {
    const { m, ada, pat, val, inv, pos } = await issued();
    const stranger = await makeUser(code, 'Sam');
    // Only the team's admins can pay; others don't even find it.
    await expect(beginInvoicePayment(db(), { payerId: pat.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(beginInvoicePayment(db(), { payerId: val.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(beginInvoicePayment(db(), { payerId: stranger.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' })).rejects.toMatchObject({ code: 'not_found' });

    const { payment, reuse } = await beginInvoicePayment(db(), { payerId: ada.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' });
    expect(reuse).toBe(false);
    expect(payment).toMatchObject({ amountMinor: inv.amountMinor, status: 'created' });
    await attachInvoiceCheckout(db(), payment.id, { providerRef: `sandbox-${payment.id}`, checkoutUrl: `/pay/sandbox?i=${payment.id}` });
    // Back at the invoice before paying: the same checkout.
    expect(await beginInvoicePayment(db(), { payerId: ada.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' })).toMatchObject({ reuse: true, payment: { id: payment.id } });
    // Admins and finance can see it; posters can't.
    expect((await paymentsForInvoice(db(), ada.claims, inv.invoiceId)).map((p) => p.id)).toEqual([payment.id]);
    expect(await paymentsForInvoice(db(), pat.claims, inv.invoiceId)).toEqual([]);

    const r = await webhook(m.id, { type: 'payment.succeeded', intentId: payment.id, amountMinor: inv.amountMinor, currency: m.currencyCode }, `evt-${payment.id}`);
    expect(r.results[0]?.invoice?.paid).toMatchObject({ invoiceId: inv.invoiceId, payerId: ada.id, amountMinor: inv.amountMinor });
    const [row] = await db().select().from(businessInvoices).where(eq(businessInvoices.id, inv.invoiceId));
    expect(row).toMatchObject({ status: 'paid', paidVia: 'online', paymentId: payment.id, paidReference: `sandbox-${payment.id}`, markedPaidBy: null });
    expect(await billingFor(db(), pos)).toMatchObject({ owedMinor: 0n, overdue: false });
    expect((await webhook(m.id, { type: 'payment.succeeded', intentId: payment.id, amountMinor: inv.amountMinor, currency: m.currencyCode }, `evt-${payment.id}`)).outcome).toBe('duplicate');
    await expect(beginInvoicePayment(db(), { payerId: ada.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' })).rejects.toMatchObject({ code: 'already_paid' });
    await rejects(markInvoicePaid(db(), { adminId: (await makeAdmin(code, ['finance'])).id, scope: [m.id], invoiceId: inv.invoiceId, reference: 'TRF-1' }), BusinessError, 'already_paid');
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);

    // Clients only read; a paid payment and invoice are final.
    await expectDbError(asUser(db(), ada.claims, (tx) => tx.insert(businessInvoicePayments).values({ id: crypto.randomUUID(), invoiceId: inv.invoiceId, businessId: pos.id, marketId: m.id,
      payerId: ada.id, provider: 'sandbox-pay', amountMinor: inv.amountMinor, currency: m.currencyCode })), /permission denied/);
    await expectDbError(db().update(businessInvoicePayments).set({ status: 'failed' }).where(eq(businessInvoicePayments.id, payment.id)), /cannot go from succeeded/);
    await expectDbError(db().update(businessInvoices).set({ paidVia: 'transfer' }).where(eq(businessInvoices.id, inv.invoiceId)), /final/);
  });

  it('a declined payment can be tried again; only admins of that business can start one, for the whole invoice', async () => {
    const { m, ada, pat, inv, pos } = await issued();
    const { payment } = await beginInvoicePayment(db(), { payerId: ada.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' });
    await attachInvoiceCheckout(db(), payment.id, { providerRef: `sandbox-${payment.id}`, checkoutUrl: '/x' });
    await webhook(m.id, { type: 'payment.failed', intentId: payment.id });
    expect((await db().select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, payment.id)))[0]!.status).toBe('failed');
    const again = await beginInvoicePayment(db(), { payerId: ada.id, invoiceId: inv.invoiceId, provider: 'sandbox-pay' });
    expect(again.reuse).toBe(false);
    expect(again.payment.id).not.toBe(payment.id);
    // Straight in the database: not for part of it, and not by a poster.
    const row = { invoiceId: inv.invoiceId, businessId: pos.id, marketId: m.id, provider: 'sandbox-pay', currency: m.currencyCode };
    await expectDbError(db().insert(businessInvoicePayments).values({ ...row, id: crypto.randomUUID(), payerId: ada.id, amountMinor: 1n }), /whole invoice/);
    await expectDbError(db().insert(businessInvoicePayments).values({ ...row, id: crypto.randomUUID(), payerId: pat.id, amountMinor: inv.amountMinor }), /admins/);
  });

  it('paid twice (online after a transfer was marked) or the wrong amount: refunded through the provider', async () => {
    const { m, fin, ada, inv, payment, r } = await paidTwice();
    // The transfer arrived first, so the checkout was dropped; the card was charged anyway, and that money isn't kept.
    expect(r.results[0]?.invoice).toMatchObject({ paid: null, refundDue: { paymentId: payment.id, reason: 'already_paid' } });
    expect((await db().select().from(businessInvoices).where(eq(businessInvoices.id, inv.invoiceId)))[0]).toMatchObject({ paidVia: 'transfer', paidReference: 'TRF-555' });
    expect(await row(payment.id)).toMatchObject({ status: 'refund_due', receivedMinor: inv.amountMinor });
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);
    expect((await invoiceRefundsToSend(db())).map((p) => p.id)).toContain(payment.id);
    // Waiting to go out is normal, not a finding.
    expect((await internalChecks(db(), { id: m.id, currency: m.currencyCode })).some((f) => f.subjectKey === payment.id)).toBe(false);

    // Sent to the provider, which refunds it at once.
    const out = await executeInvoiceRefund(db(), payment.id, sandbox, await ctxFor(code));
    expect(out).toMatchObject({ status: 'refunded', refunded: { paymentId: payment.id, payerId: ada.id, amountMinor: inv.amountMinor, number: inv.number } });
    expect(await row(payment.id)).toMatchObject({ status: 'refunded', refundedVia: 'provider', refundProviderRef: `sandbox-refund-${payment.id}`, refundedBy: null });
    expect(await executeInvoiceRefund(db(), payment.id, sandbox, await ctxFor(code))).toMatchObject({ status: 'skipped' });
    await expect(markInvoicePaymentRefunded(db(), { adminId: fin.id, scope: [m.id], paymentId: payment.id, reference: 'RF-123' })).rejects.toMatchObject({ code: 'wrong_status' });
    expect((await invoicePaymentsToRefund(db(), [m.id])).map((p) => p.id)).not.toContain(payment.id);
    // The provider's webhook for the same refund changes nothing.
    const again = await refundWebhook(m.id, 'refund.succeeded', `sandbox-${payment.id}`, `sandbox-refund-${payment.id}`, { amountMinor: inv.amountMinor, currency: m.currencyCode });
    expect(again.results).toEqual([]);
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);
    await expectDbError(db().update(businessInvoicePayments).set({ refundReference: 'zzz' }).where(eq(businessInvoicePayments.id, payment.id)), /final/);

    // The wrong amount: held too, and the invoice stays open.
    const other = await issued();
    const { payment: p2 } = await beginInvoicePayment(db(), { payerId: other.ada.id, invoiceId: other.inv.invoiceId, provider: 'sandbox-pay' });
    const r2 = await webhook(m.id, { type: 'payment.succeeded', intentId: p2.id, amountMinor: other.inv.amountMinor - 1n, currency: m.currencyCode });
    expect(r2.results[0]?.invoice?.refundDue).toMatchObject({ reason: 'amount_mismatch' });
    expect((await db().select().from(businessInvoices).where(eq(businessInvoices.id, other.inv.invoiceId)))[0]!.status).toBe('open');
    expect(await row(p2.id)).toMatchObject({ status: 'refund_due', receivedMinor: other.inv.amountMinor - 1n });
    // What arrived can't be rewritten while it's being refunded.
    await expectDbError(db().update(businessInvoicePayments).set({ receivedMinor: 1n }).where(eq(businessInvoicePayments.id, p2.id)), /cannot change what was received/);
    expect(await executeInvoiceRefund(db(), p2.id, sandbox, await ctxFor(code))).toMatchObject({ status: 'refunded', refunded: { amountMinor: other.inv.amountMinor - 1n } });
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);
  });

  it('refunds the provider confirms later, refuses, or can only do by hand', async () => {
    // Confirmed later by webhook: matched by the payment's reference and the refund's id.
    const a = await paidTwice();
    const m = a.m;
    expect(await executeInvoiceRefund(db(), a.payment.id, laterProvider('pending'), await ctxFor(code))).toMatchObject({ status: 'pending' });
    expect(await row(a.payment.id)).toMatchObject({ status: 'refund_pending', refundProviderRef: `rf-${a.payment.id}` });
    expect((await invoiceRefundsToSend(db())).map((p) => p.id)).not.toContain(a.payment.id);
    expect((await invoicePaymentsToRefund(db(), [m.id])).find((p) => p.id === a.payment.id)).toMatchObject({ stuck: false, canRetry: false, canMarkDone: false });
    await expect(markInvoicePaymentRefunded(db(), { adminId: a.fin.id, scope: [m.id], paymentId: a.payment.id, reference: 'RF-1' })).rejects.toMatchObject({ code: 'wrong_status' });
    // A day without word: finance may confirm it from the provider's dashboard (not here: the webhook comes).
    expect((await invoicePaymentsToRefund(db(), [m.id], new Date(Date.now() + 2 * DAY))).find((p) => p.id === a.payment.id)).toMatchObject({ stuck: true, canMarkDone: true });
    const ok = await refundWebhook(m.id, 'refund.succeeded', `sandbox-${a.payment.id}`, `rf-${a.payment.id}`, { amountMinor: a.inv.amountMinor, currency: m.currencyCode });
    expect(ok.results[0]?.invoice?.refunded).toMatchObject({ paymentId: a.payment.id, payerId: a.ada.id });
    expect(await row(a.payment.id)).toMatchObject({ status: 'refunded', refundedVia: 'provider' });
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);

    // Refused: finance sends it again; a send that errors goes back for the sweeper, with the reason kept.
    const b = await paidTwice();
    await executeInvoiceRefund(db(), b.payment.id, laterProvider('pending'), await ctxFor(code));
    await refundWebhook(m.id, 'refund.failed', `sandbox-${b.payment.id}`, `rf-${b.payment.id}`, { amountMinor: b.inv.amountMinor, currency: m.currencyCode });
    expect(await row(b.payment.id)).toMatchObject({ status: 'refund_failed', refundFailureReason: 'declined_by_bank' });
    expect((await internalChecks(db(), { id: m.id, currency: m.currencyCode }))).toContainEqual(expect.objectContaining({ kind: 'invoice_payment_refund_due', subjectKey: b.payment.id }));
    expect((await invoicePaymentsToRefund(db(), [m.id])).find((p) => p.id === b.payment.id)).toMatchObject({ canRetry: true, canMarkDone: true });
    const stuck = () => asSystem(db(), 'test', (tx) => measure(tx, m.id, 'refunds_stuck', 24 * 60, new Date()));
    expect((await stuck()).count).toBeGreaterThanOrEqual(1); // staff are told (32)
    await expect(reopenInvoiceRefund(db(), { adminId: b.fin.id, scope: [], paymentId: b.payment.id })).rejects.toMatchObject({ code: 'not_found' });
    await reopenInvoiceRefund(db(), { adminId: b.fin.id, scope: [m.id], paymentId: b.payment.id });
    await expect(reopenInvoiceRefund(db(), { adminId: b.fin.id, scope: [m.id], paymentId: b.payment.id })).rejects.toMatchObject({ code: 'wrong_status' });
    expect(await executeInvoiceRefund(db(), b.payment.id, laterProvider('error'), await ctxFor(code))).toMatchObject({ status: 'retry' });
    expect(await row(b.payment.id)).toMatchObject({ status: 'refund_due', refundFailureReason: expect.stringContaining('provider timeout') });
    expect((await invoiceRefundsToSend(db())).map((p) => p.id)).toContain(b.payment.id);
    expect(await executeInvoiceRefund(db(), b.payment.id, sandbox, await ctxFor(code))).toMatchObject({ status: 'refunded' });

    // A provider that can't refund by API: finance refunds it by hand and enters the reference.
    const c = await paidTwice({ providerRef: 'sandbox-manual-x' });
    expect(await executeInvoiceRefund(db(), c.payment.id, sandbox, await ctxFor(code))).toMatchObject({ status: 'failed', reason: 'manual_required' });
    expect((await invoicePaymentsToRefund(db(), [m.id])).find((p) => p.id === c.payment.id)).toMatchObject({ status: 'refund_failed', canRetry: false, canMarkDone: true });
    await expect(reopenInvoiceRefund(db(), { adminId: c.fin.id, scope: [m.id], paymentId: c.payment.id })).rejects.toMatchObject({ code: 'wrong_status' });
    await expect(markInvoicePaymentRefunded(db(), { adminId: c.fin.id, scope: [m.id], paymentId: c.payment.id, reference: 'x' })).rejects.toMatchObject({ code: 'reference_required' });
    await expect(markInvoicePaymentRefunded(db(), { adminId: c.fin.id, scope: [], paymentId: c.payment.id, reference: 'RF-1' })).rejects.toMatchObject({ code: 'not_found' });
    expect(await markInvoicePaymentRefunded(db(), { adminId: c.fin.id, scope: [m.id], paymentId: c.payment.id, reference: 'RF-123' })).toMatchObject({ payerId: c.ada.id });
    expect(await row(c.payment.id)).toMatchObject({ status: 'refunded', refundedVia: 'manual', refundReference: 'RF-123', refundedBy: c.fin.id });
    expect((await internalChecks(db(), { id: m.id, currency: m.currencyCode })).some((f) => f.subjectKey === c.payment.id)).toBe(false);

    // Taken by a provider the market no longer uses: not sent to the new one.
    const d = await paidTwice();
    const other = Object.assign(Object.create(sandbox) as PaymentProvider, { key: 'paystack' });
    expect(await executeInvoiceRefund(db(), d.payment.id, other, await ctxFor(code))).toMatchObject({ status: 'failed', reason: 'provider_changed' });
    await expect(trialBalance(db(), m.id, m.currencyCode)).resolves.toBe(0n);
  });
});
