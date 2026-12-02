/**
 * Characterization tests for the orchestration layer (src/server/workflows + friends): after each
 * errand step, WHO is notified, with WHICH type, and with what payload (deep-link URL, formatted
 * amounts and times). These pin today's behaviour so the layer can be restructured safely.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { errands, notifications, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { startErrand, withdrawByRunner } from '@/modules/errands/fulfilment';
import { fanOutPublished, onAccepted, onFulfilment, onKycDecision, onMessage, onSupportMessage, onTopup, sweep } from '@/server/workflows';
import { fund } from './pay-helpers';
import { db, makeUser, market } from './helpers';

type Code = 'NG' | 'VC';
const areaSlug = (code: Code) => (code === 'NG' ? 'wuse-2' : 'kingstown');
async function areaOf(code: Code) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, areaSlug(code))));
  return a!;
}
async function verifiedRunner(code: Code) {
  const u = await makeUser(code, 'Rita');
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await areaOf(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
async function post(code: Code, customerId: string) {
  const m = await market(code);
  const area = await areaOf(code);
  return createErrand(db(), {
    customerId, marketId: m.id, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate opposite the bank', contactName: null, contactPhoneE164: null, instructions: null }],
  });
}
async function latest(userId: string) {
  const [n] = await db().select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt), desc(notifications.id)).limit(1);
  if (!n) return null;
  const { coalesceKey, ...payload } = n.payload as Record<string, unknown>;
  return { type: n.type, payload, ...(coalesceKey !== null ? { coalesceKey } : {}) };
}

describe.each(['NG', 'VC'] as const)('workflows — %s', (code) => {
  const slug = code.toLowerCase();

  it('fan-out on publish tells Runners in the area, with the price fields and the Runner deep link', async () => {
    const customer = await makeUser(code, 'Cora');
    const runner = await verifiedRunner(code);
    const { errandId } = await post(code, customer.id);
    await fanOutPublished(errandId);
    const m = await market(code);
    expect(await latest(runner.id)).toEqual({
      type: 'errand_nearby',
      payload: {
        title: 'Deliver a parcel', errandId, priceMinor: '250000', currency: m.currencyCode, minorUnit: m.currencyMinorUnit,
        displaySymbol: m.currencyDisplaySymbol, formatLocale: m.formatLocale, marketSlug: slug, url: `/en/${slug}/runner/errands/${errandId}`,
      },
    });
  });

  it('accept → customer told, with the Runner name and the errand link', async () => {
    const customer = await makeUser(code, 'Cora');
    const runner = await verifiedRunner(code);
    const { errandId } = await post(code, customer.id);
    const r = await acceptErrand(db(), runner.id, errandId, 250000n);
    await onAccepted(r, 'Rita');
    expect(await latest(customer.id)).toEqual({ type: 'errand_accepted', payload: { title: 'Deliver a parcel', runner: 'Rita', errandId, url: `/en/${slug}/errands/${errandId}` } });
  });

  it('fulfilment steps notify the other party only', async () => {
    const customer = await makeUser(code, 'Cora');
    const runner = await verifiedRunner(code);
    const { errandId } = await post(code, customer.id);
    await acceptErrand(db(), runner.id, errandId, 250000n);
    await fund(customer.id, errandId);
    const f = { errandId, marketId: (await market(code)).id, customerId: customer.id, runnerId: runner.id, title: 'Deliver a parcel' };
    const base = { title: 'Deliver a parcel', errandId, url: `/en/${slug}/errands/${errandId}`, runner: 'Rita', customer: 'Cora' };
    await onFulfilment('paid', f, { runner: 'Rita', customer: 'Cora' });
    expect(await latest(runner.id)).toEqual({ type: 'errand_paid', payload: base });
    await onFulfilment('started', f, { runner: 'Rita', customer: 'Cora' });
    expect(await latest(customer.id)).toEqual({ type: 'errand_started', payload: base });
    await onFulfilment('completed', f, { runner: 'Rita', customer: 'Cora' });
    expect(await latest(customer.id)).toEqual({ type: 'errand_completed', payload: base });
    await onFulfilment('confirmed', f, { runner: 'Rita', customer: 'Cora' });
    expect(await latest(runner.id)).toEqual({ type: 'errand_confirmed', payload: base });
    await onFulfilment('cancelled', f, {});
    expect(await latest(runner.id)).toEqual({ type: 'errand_cancelled', payload: { ...base, runner: '', customer: '' } });
  });

  it('top-up notifications carry the amount formatted for the market', async () => {
    const customer = await makeUser(code, 'Cora');
    const runner = await verifiedRunner(code);
    const m = await market(code);
    const f = { errandId: '00000000-0000-7000-8000-000000000001', marketId: m.id, customerId: customer.id, runnerId: runner.id, title: 'Shop', amountMinor: 150050n };
    await onTopup('requested', f);
    const amount = code === 'NG' ? '₦1,500.50' : 'EC$1,500.50';
    expect(await latest(customer.id)).toEqual({ type: 'topup_requested', payload: { title: 'Shop', errandId: f.errandId, amount, url: `/en/${slug}/errands/${f.errandId}` } });
    await onTopup('paid', f);
    expect(await latest(runner.id)).toEqual({ type: 'topup_paid', payload: { title: 'Shop', errandId: f.errandId, amount, url: `/en/${slug}/errands/${f.errandId}` } });
    await onTopup('declined', f);
    expect(await latest(runner.id)).toEqual({ type: 'topup_declined', payload: { title: 'Shop', errandId: f.errandId, url: `/en/${slug}/errands/${f.errandId}` } });
  });

  it('messages, support and KYC decisions deep-link into the market (support staff into admin)', async () => {
    const a = await makeUser(code, 'Ann');
    const staff = await makeUser(code, 'Staff');
    const m = await market(code);
    await onMessage({ recipientId: a.id, marketId: m.id, conversationId: 'c1', senderName: 'Bo', preview: 'x'.repeat(100) });
    expect(await latest(a.id)).toEqual({ type: 'new_message', payload: { sender: 'Bo', preview: 'x'.repeat(80), conversationId: 'c1', url: `/en/${slug}/messages/c1` }, coalesceKey: 'conversation:c1' });
    await onSupportMessage({ threadId: 't1', marketId: m.id, userId: a.id, assignedTo: null, fromStaff: true, senderName: 'Staff', preview: 'hi', isNew: false });
    expect(await latest(a.id)).toEqual({ type: 'support_reply', payload: { preview: 'hi', threadId: 't1', url: `/en/${slug}/support/t1` }, coalesceKey: 'support:t1' });
    await onSupportMessage({ threadId: 't2', marketId: m.id, userId: a.id, assignedTo: staff.id, fromStaff: false, senderName: 'Ann', preview: 'help', isNew: true });
    expect(await latest(staff.id)).toEqual({ type: 'support_new', payload: { sender: 'Ann', preview: 'help', threadId: 't2', url: '/en/admin/support/t2' }, coalesceKey: 'support-staff:t2' });
    await onKycDecision(a.id, m.id, 'approved');
    expect(await latest(a.id)).toEqual({ type: 'kyc_approved', payload: { url: `/en/${slug}/runner/verify` } });
  });

  it('Runner backing out re-publishes; the customer is told', async () => {
    const customer = await makeUser(code, 'Cora');
    const runner = await verifiedRunner(code);
    const { errandId } = await post(code, customer.id);
    await acceptErrand(db(), runner.id, errandId, 250000n);
    const f = await withdrawByRunner(db(), runner.id, errandId);
    await onFulfilment('withdrew', f, { runner: 'Rita', customer: 'Cora' });
    expect((await latest(customer.id))?.type).toBe('runner_withdrew');
  });

  it('sweep: confirm reminders carry the auto-release time in the market time zone', async () => {
    const customer = await makeUser(code, 'Cora');
    const runner = await verifiedRunner(code);
    const { errandId } = await post(code, customer.id);
    await acceptErrand(db(), runner.id, errandId, 250000n);
    await fund(customer.id, errandId);
    await startErrand(db(), runner.id, errandId);
    // Completed 13h ago (the first reminder offset has passed); photo upload is covered in fulfilment.test.ts.
    await db().execute(sql`update errands set status = 'completed_pending_confirmation', completed_at = now() - interval '13 hours',
      auto_release_at = now() + interval '11 hours', reminders_sent = 0, version = version + 1 where id = ${errandId}`);
    const [row] = await db().select({ autoReleaseAt: errands.autoReleaseAt }).from(errands).where(eq(errands.id, errandId));
    await sweep(new Date());
    const n = await latest(customer.id);
    const tz = code === 'NG' ? 'Africa/Lagos' : 'America/St_Vincent';
    expect(n).toEqual({
      type: 'confirm_reminder',
      payload: { title: 'Deliver a parcel', errandId, when: new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }).format(row!.autoReleaseAt!), url: `/en/${slug}/errands/${errandId}` },
    });
  });
});
