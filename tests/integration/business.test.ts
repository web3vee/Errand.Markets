import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { businessAccounts, businessInvites, businessMembers, errandEvents, errandItems, errands, places, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand, editPrice, ErrandError, publishDraft } from '@/modules/errands/service';
import { cancelByCustomer } from '@/modules/errands/fulfilment';
import { deleteAccount } from '@/modules/identity/deletion';
import { exportAccountData } from '@/modules/identity/export';
import {
  BusinessError, changeRole, closeBusiness, createBusiness, getBusiness, inviteMember, listMyBusinesses, listMyInvites, postingBusinesses,
  removeMember, respondToInvite, revokeInvite, setLimits, statement, teamErrands,
} from '@/modules/business/service';
import { localMonth } from '@/modules/business/domain/business';
import { ALL_MARKET_CODES, firstAreaSlug } from '../fixtures/markets';
import { fund } from './pay-helpers';
import { db, expectDbError, makeUser, market } from './helpers';

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function verifiedRunner(code: string, name: string) {
  const u = await makeUser(code, name);
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await areaOf(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
type Who = { id: string; marketId: string };
async function post(code: string, who: Who, opts: { businessId?: string | null; priceMinor?: bigint; items?: bigint; publish?: boolean } = {}) {
  const area = await areaOf(code);
  const items = opts.items ? [{ name: 'Printer paper', qty: 1, estUnitPriceMinor: opts.items }] : [];
  return (await createErrand(db(), {
    customerId: who.id, marketId: who.marketId, categoryKey: 'shopping', title: 'Office run', description: 'For the team', priceMinor: opts.priceMinor ?? 100000n,
    requiresPurchase: items.length > 0, items, windowKind: 'asap', windowEnd: null, mediaIds: [], publish: opts.publish ?? true, businessAccountId: opts.businessId ?? null,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Reception desk', contactName: 'Front desk', contactPhoneE164: null, instructions: null }],
  })).errandId;
}
const rejects = async (p: Promise<unknown>, cls: typeof ErrandError | typeof BusinessError, code: string) => {
  await expect(p).rejects.toBeInstanceOf(cls);
  await expect(p).rejects.toMatchObject({ code });
};
/** A team: Ada (admin) invites Pat (poster) and Val (viewer), who accept. */
async function team(code: string) {
  const ada = await makeUser(code, 'Ada');
  const pat = await makeUser(code, 'Pat');
  const val = await makeUser(code, 'Val');
  const { businessId } = await createBusiness(db(), ada.id, ada.marketId, '  Kola   Foods  ');
  for (const [who, role] of [[pat, 'poster'], [val, 'viewer']] as const) {
    const inv = await inviteMember(db(), ada.id, businessId, who.phone, role);
    expect(inv.inviteeId).toBe(who.id);
    await respondToInvite(db(), who.id, inv.inviteId, true);
  }
  return { ada, pat, val, businessId };
}

describe.each(ALL_MARKET_CODES)('business accounts — %s', (code) => {
  it('builds a team by invitation to a verified number', async () => {
    const ada = await makeUser(code, 'Ada');
    const pat = await makeUser(code, 'Pat');
    const eve = await makeUser(code, 'Eve');
    await rejects(createBusiness(db(), ada.id, ada.marketId, ' x '), BusinessError, 'name_invalid');
    const { businessId } = await createBusiness(db(), ada.id, ada.marketId, '  Kola   Foods  ');
    expect(await listMyBusinesses(db(), ada.claims)).toEqual([{ id: businessId, name: 'Kola Foods', role: 'admin', status: 'active', members: 1 }]);

    // Only admins invite; the number must look like a phone number.
    await rejects(inviteMember(db(), pat.id, businessId, pat.phone, 'poster'), BusinessError, 'not_found');
    await rejects(inviteMember(db(), ada.id, businessId, '12345', 'poster'), BusinessError, 'phone_invalid');
    await rejects(inviteMember(db(), ada.id, businessId, ada.phone, 'poster'), BusinessError, 'already_member');
    const first = await inviteMember(db(), ada.id, businessId, pat.phone, 'viewer');
    const again = await inviteMember(db(), ada.id, businessId, pat.phone, 'poster'); // renews: one pending per number
    expect(again.inviteId).not.toBe(first.inviteId);
    const pending = await db().select().from(businessInvites).where(and(eq(businessInvites.businessId, businessId), sql`ended_at is null`));
    expect(pending).toHaveLength(1);

    // Pat sees it (by their number); Eve doesn't, and can't answer it.
    expect(await listMyInvites(db(), pat.claims)).toMatchObject([{ id: again.inviteId, businessName: 'Kola Foods', role: 'poster', invitedBy: 'Ada' }]);
    expect(await listMyInvites(db(), eve.claims)).toEqual([]);
    expect(await asUser(db(), eve.claims, (tx) => tx.select().from(businessInvites).where(eq(businessInvites.businessId, businessId)))).toHaveLength(0);
    await rejects(respondToInvite(db(), eve.id, again.inviteId, true), BusinessError, 'invite_invalid');
    await rejects(respondToInvite(db(), pat.id, first.inviteId, true), BusinessError, 'invite_invalid'); // replaced

    await respondToInvite(db(), pat.id, again.inviteId, true);
    await rejects(respondToInvite(db(), pat.id, again.inviteId, true), BusinessError, 'invite_invalid'); // used
    const view = await getBusiness(db(), pat.claims, businessId);
    expect(view).toMatchObject({ name: 'Kola Foods', role: 'poster', invites: [] }); // invites are for admins
    expect(view!.members.map((m) => [m.name, m.role])).toEqual([['Ada', 'admin'], ['Pat', 'poster']]);
    expect(await getBusiness(db(), eve.claims, businessId)).toBeNull();

    // Expired and revoked invitations can't be used.
    const late = await inviteMember(db(), ada.id, businessId, eve.phone, 'viewer', new Date(Date.now() - 8 * 86_400_000));
    await rejects(respondToInvite(db(), eve.id, late.inviteId, true), BusinessError, 'invite_invalid');
    const r = await inviteMember(db(), ada.id, businessId, eve.phone, 'viewer');
    await revokeInvite(db(), ada.id, businessId, r.inviteId);
    await rejects(respondToInvite(db(), eve.id, r.inviteId, true), BusinessError, 'invite_invalid');

    // Clients can't write any of it.
    for (const q of [
      (tx: any) => tx.insert(businessMembers).values({ businessId, userId: eve.id, role: 'admin' }),
      (tx: any) => tx.update(businessAccounts).set({ monthlyBudgetMinor: 1n }).where(eq(businessAccounts.id, businessId)),
    ]) await expectDbError(asUser(db(), eve.claims, q), /permission denied/);
  });

  it('the team sees team errands, not each other\'s personal ones; only admins and posters post for it', async () => {
    const { ada, pat, val, businessId } = await team(code);
    const eve = await makeUser(code, 'Eve');
    const forTeam = await post(code, pat, { businessId, items: 5000n });
    const personal = await post(code, pat);
    const draft = await post(code, pat, { businessId, publish: false });

    for (const who of [ada, val]) {
      const rows = await asUser(db(), who.claims, (tx) => tx.select({ id: errands.id }).from(errands).where(sql`${errands.id} in (${forTeam}, ${personal})`));
      expect(rows.map((r) => r.id)).toEqual([forTeam]);
      expect(await asUser(db(), who.claims, (tx) => tx.select().from(errandItems).where(eq(errandItems.errandId, forTeam)))).toHaveLength(1);
      expect((await asUser(db(), who.claims, (tx) => tx.select().from(errandEvents).where(eq(errandEvents.errandId, forTeam)))).length).toBeGreaterThan(0);
      // Exact places stay with the poster (and later the Runner).
      expect(await asUser(db(), who.claims, (tx) => tx.select().from(places).where(eq(places.ownerId, pat.id)))).toHaveLength(0);
      // Someone else's draft isn't listed yet.
      expect((await teamErrands(db(), who.claims, businessId)).map((e) => e.id)).toEqual([forTeam]);
    }
    expect((await teamErrands(db(), pat.claims, businessId)).map((e) => e.id).sort()).toEqual([draft, forTeam].sort());
    expect(await asUser(db(), eve.claims, (tx) => tx.select().from(errands).where(eq(errands.id, forTeam)))).toHaveLength(0);
    expect(await teamErrands(db(), eve.claims, businessId)).toEqual([]);

    // Viewers and outsiders can't post for it; neither can anyone by writing the row directly.
    await rejects(post(code, val, { businessId }), ErrandError, 'business_not_allowed');
    await rejects(post(code, eve, { businessId }), ErrandError, 'business_not_allowed');
    expect((await postingBusinesses(db(), pat.id)).map((b) => b.id)).toEqual([businessId]);
    expect(await postingBusinesses(db(), val.id)).toEqual([]);
    const own = await post(code, eve);
    await expectDbError(db().update(errands).set({ businessAccountId: businessId }).where(eq(errands.id, own)), /cannot change/);
    await expectDbError(db().update(errands).set({ businessAccountId: null }).where(eq(errands.id, forTeam)), /cannot change/);

    // A poster removed from the team can't publish their old business draft.
    await removeMember(db(), ada.id, businessId, pat.id);
    await rejects(publishDraft(db(), pat.id, draft), ErrandError, 'business_not_allowed');
    expect(await asUser(db(), pat.claims, (tx) => tx.select().from(errands).where(eq(errands.id, forTeam)))).toHaveLength(1); // still their own errand
  });

  it('enforces the per-errand cap and the monthly budget, in the service and in the database', async () => {
    const { ada, pat, businessId } = await team(code);
    await rejects(setLimits(db(), pat.id, businessId, { monthlyBudgetMinor: 1n, errandCapMinor: null }), BusinessError, 'not_allowed');
    await rejects(setLimits(db(), ada.id, businessId, { monthlyBudgetMinor: 0n, errandCapMinor: null }), BusinessError, 'amount_invalid');
    await setLimits(db(), ada.id, businessId, { monthlyBudgetMinor: 300000n, errandCapMinor: 150000n });

    // Cap: price + estimated items.
    await rejects(post(code, pat, { businessId, priceMinor: 100000n, items: 60000n }), ErrandError, 'business_over_cap');
    await rejects(post(code, pat, { businessId, priceMinor: 160000n, publish: false }), ErrandError, 'business_over_cap'); // drafts too
    const a = await post(code, pat, { businessId, priceMinor: 100000n, items: 50000n }); // 150 000: exactly the cap
    const b = await post(code, ada, { businessId, priceMinor: 120000n });                 // 270 000 this month
    expect((await getBusiness(db(), ada.claims, businessId))!.spentMinor).toBe(270000n);

    // Budget: 30 000 left.
    await rejects(post(code, pat, { businessId, priceMinor: 40000n }), ErrandError, 'business_over_budget');
    const draft = await post(code, pat, { businessId, priceMinor: 40000n, publish: false }); // drafts don't count
    await rejects(publishDraft(db(), pat.id, draft), ErrandError, 'business_over_budget');
    const [e] = await db().select().from(errands).where(eq(errands.id, b));
    await rejects(editPrice(db(), ada.id, b, 151000n, e!.version), ErrandError, 'business_over_cap');
    // The database says the same if the service is skipped.
    await expectDbError(db().update(errands).set({ status: 'open', publishedAt: new Date() }).where(eq(errands.id, draft)), /business_over_budget/);
    await expectDbError(db().update(errands).set({ priceMinor: 200000n }).where(eq(errands.id, a)), /business_over_cap/);

    // Cancelling frees its share of the budget.
    await cancelByCustomer(db(), ada.id, b, null);
    await publishDraft(db(), pat.id, draft);
    expect((await getBusiness(db(), ada.claims, businessId))!.spentMinor).toBe(190000n);
    const c = await post(code, ada, { businessId, priceMinor: 100000n }); // 290 000
    const [ce] = await db().select().from(errands).where(eq(errands.id, c));
    await rejects(editPrice(db(), ada.id, c, 120000n, ce!.version), ErrandError, 'business_over_budget');
    await editPrice(db(), ada.id, c, 110000n, ce!.version); // exactly the budget
    // No limits: anything goes.
    await setLimits(db(), ada.id, businessId, { monthlyBudgetMinor: null, errandCapMinor: null });
    await post(code, pat, { businessId, priceMinor: 900000n });
  });

  it('always keeps an admin; the last one out closes the business', async () => {
    const { ada, pat, val, businessId } = await team(code);
    await rejects(changeRole(db(), ada.id, businessId, ada.id, 'viewer'), BusinessError, 'last_admin');
    await rejects(removeMember(db(), ada.id, businessId, ada.id), BusinessError, 'last_admin');
    await rejects(changeRole(db(), pat.id, businessId, val.id, 'admin'), BusinessError, 'not_allowed');
    await rejects(removeMember(db(), pat.id, businessId, val.id), BusinessError, 'not_allowed');
    await expectDbError(db().delete(businessMembers).where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.userId, ada.id))), /at least one admin/);

    await changeRole(db(), ada.id, businessId, pat.id, 'admin');
    await removeMember(db(), ada.id, businessId, ada.id); // hand-over done: Ada can leave
    await removeMember(db(), val.id, businessId, val.id); // anyone can leave
    expect(await removeMember(db(), pat.id, businessId, pat.id)).toEqual({ closed: true });
    const [b] = await db().select().from(businessAccounts).where(eq(businessAccounts.id, businessId));
    expect(b!.status).toBe('closed');
    await expectDbError(db().update(businessAccounts).set({ status: 'active', closedAt: null }).where(eq(businessAccounts.id, businessId)), /cannot be reopened/);
  });

  it('closing stops posting and ends invitations; the team keeps its history', async () => {
    const { ada, pat, businessId } = await team(code);
    const eve = await makeUser(code, 'Eve');
    const earlier = await post(code, pat, { businessId });
    const draft = await post(code, pat, { businessId, publish: false });
    const inv = await inviteMember(db(), ada.id, businessId, eve.phone, 'viewer');
    await rejects(closeBusiness(db(), pat.id, businessId), BusinessError, 'not_allowed');
    await closeBusiness(db(), ada.id, businessId);
    expect(await listMyInvites(db(), eve.claims)).toEqual([]);
    await rejects(respondToInvite(db(), eve.id, inv.inviteId, true), BusinessError, 'invite_invalid');
    await rejects(post(code, pat, { businessId }), ErrandError, 'business_not_allowed');
    await rejects(publishDraft(db(), pat.id, draft), ErrandError, 'business_not_allowed');
    await rejects(inviteMember(db(), ada.id, businessId, eve.phone, 'viewer'), BusinessError, 'closed');
    expect((await teamErrands(db(), ada.claims, businessId)).map((e) => e.id)).toEqual([earlier]);
    expect((await listMyBusinesses(db(), pat.claims))[0]).toMatchObject({ status: 'closed' });
  });

  it('the monthly statement shows each team errand with what was paid, for members only', async () => {
    const { ada, pat, val, businessId } = await team(code);
    const eve = await makeUser(code, 'Eve');
    const rita = await verifiedRunner(code, 'Rita');
    const paid = await post(code, pat, { businessId, priceMinor: 100000n });
    const unpaid = await post(code, ada, { businessId, priceMinor: 80000n });
    await post(code, pat); // personal: not on the statement
    await post(code, pat, { businessId, publish: false }); // never published: not on it
    await acceptErrand(db(), rita.id, paid, 100000n);
    const { intent } = await fund(pat.id, paid);

    const m = await market(code);
    const month = localMonth(new Date(), m.timezone);
    const s = await statement(db(), val.claims, businessId, month);
    expect(s!.rows.map((r) => [r.errandId, r.postedBy])).toEqual([[paid, 'Pat'], [unpaid, 'Ada']]);
    expect(s!.rows[0]).toMatchObject({ valueMinor: 100000n, paidMinor: intent.amountMinor, refundedMinor: 0n, status: 'funded' });
    expect(s!.rows[1]).toMatchObject({ paidMinor: 0n });
    expect(s!.totals).toMatchObject({ valueMinor: 180000n, paidMinor: intent.amountMinor, netMinor: intent.amountMinor });
    expect(await statement(db(), eve.claims, businessId, month)).toBeNull();
    expect((await statement(db(), ada.claims, businessId, '2001-01'))!.rows).toEqual([]);
  });

  it('deleting an account hands the team over and appears in the data export', async () => {
    const { ada, pat, businessId } = await team(code);
    const solo = await makeUser(code, 'Solo');
    const { businessId: soloBiz } = await createBusiness(db(), solo.id, solo.marketId, 'One Person Co');
    const data = await exportAccountData(db(), ada.id);
    expect(data!.businessAccounts).toMatchObject([{ id: businessId, name: 'Kola Foods', role: 'admin' }]);

    expect((await deleteAccount(db(), ada.id)).ok).toBe(true);
    const rows = await db().select().from(businessMembers).where(eq(businessMembers.businessId, businessId)).orderBy(businessMembers.createdAt);
    expect(rows.map((r) => [r.userId, r.role])).toEqual([[pat.id, 'admin'], [expect.any(String), 'viewer']]);
    expect((await deleteAccount(db(), solo.id)).ok).toBe(true);
    const [b] = await db().select().from(businessAccounts).where(eq(businessAccounts.id, soloBiz));
    expect(b!.status).toBe('closed');
  });
});
