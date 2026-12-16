import { and, asc, desc, eq, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import {
  blocks, conversations, errandCategories, errandEvents, errandItems, errandStops, errands, marketFeeSchedules, markets, media, offers, places, prohibitedItems, runnerProfiles, runnerRules, runnerServiceAreas, serviceAreas, userRoles, users,
} from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import type { LocalizedText } from '@/lib/localized-text';
import { attachErrandMedia } from '../media/service';
import { areaContaining, isValidLatLng, pointInGeometry, type AreaGeometry } from './domain/geo';
import { screenText } from './domain/screening';
import { findContactDetails } from '../messaging/domain/contact-guard';
import { ACTIVE_RUNNER_STATUSES, checkAccept, type ErrandStatus } from './domain/state-machine';
import { heldForSomeoneElse, holdEndsAt, reservationActive } from '../rehire/domain/rehire';
import { checkPostFor } from '../business/service';
import { errandValue } from '../business/domain/business';
import { guideAtPublish } from '../pricing/guide';
import { priorityFee, type RoundingMode } from '../pricing/domain/quote';

export class ErrandError extends Error {
  constructor(public readonly code: string, public readonly detail?: Record<string, unknown>) { super(code); }
}

// ── Config ───────────────────────────────────────────────────────────────────
export async function marketplaceConfig(db: DbLike, marketId: string) {
  const [fees] = await db.select().from(marketFeeSchedules).where(and(eq(marketFeeSchedules.marketId, marketId), isNull(marketFeeSchedules.effectiveTo)));
  const [rules] = await db.select().from(runnerRules).where(and(eq(runnerRules.marketId, marketId), isNull(runnerRules.effectiveTo)));
  if (!fees || !rules) throw new Error(`market ${marketId} has no current fee schedule / runner rules`);
  return { fees, rules };
}
type DbLike = Db | Tx;

// ── Create / publish ─────────────────────────────────────────────────────────
export type StopInput = {
  kind: 'pickup' | 'purchase' | 'collect' | 'dropoff';
  serviceAreaId: string; lat: number | null; lng: number | null; pinSource: 'area_center' | 'device' | 'map';
  landmark: string; contactName: string | null; contactPhoneE164: string | null; instructions: string | null;
};
export type CreateErrandInput = {
  customerId: string; marketId: string; categoryKey: string; title: string; description: string; priceMinor: bigint;
  requiresPurchase: boolean; items: { name: string; qty: number; estUnitPriceMinor: bigint }[];
  stops: StopInput[]; windowKind: 'asap' | 'by_time'; windowEnd: Date | null; mediaIds: string[]; publish: boolean;
  /** Rehire (17): offer it first to one of the customer's saved Runners. */
  offerFirstTo?: string | null;
  /** Business accounts (18): post it for this team (the poster must be one of its admins or posters). */
  businessAccountId?: string | null;
  /** Scheduled errands (19): posted by this schedule. */
  scheduleId?: string | null;
  /** Priority errands (28): shown first to Runners, for the market's priority fee. */
  priority?: boolean;
};
export type PublishOutcome = { errandId: string; status: 'draft' | 'open'; heldForReview: boolean };

/**
 * Every check createErrand makes before writing anything, plus prohibited-item screening's hard
 * blocks. Scheduled errands (19) run it when the schedule is made, so a bad template fails then and
 * not every week. `now` is when the errand would be posted.
 */
export async function validateErrandInput(db: Db, input: CreateErrandInput, now: Date): Promise<void> {
  await asSystem(db, 'errands.validate (customer session verified by caller)', async (tx) => {
    const prepared = await prepareErrand(tx, input, now);
    const rules = await tx.select().from(prohibitedItems).where(and(eq(prohibitedItems.marketId, input.marketId), eq(prohibitedItems.active, true)));
    const screen = screenText(
      [input.title, input.description, ...prepared.items.map((i) => i.name), ...input.stops.flatMap((st) => [st.instructions ?? '', st.landmark])],
      rules.map((r) => ({ id: r.id, label: r.label, keywords: r.keywords, action: r.action })),
    );
    if (screen.action === 'block') throw new ErrandError('prohibited', { labels: [...new Set(screen.matches.map((m) => m.label))] });
  });
}

async function prepareErrand(tx: Tx, input: CreateErrandInput, now: Date) {
  // Share lock: waits for an account deletion in progress (identity/deletion.ts), then sees its result.
  const [u] = await tx.select({ marketId: users.marketId, status: users.status }).from(users).where(eq(users.id, input.customerId)).for('share');
  if (!u || u.status !== 'active' || u.marketId !== input.marketId) throw new ErrandError('account_not_allowed');
  const [cat] = await tx.select().from(errandCategories)
    .where(and(eq(errandCategories.marketId, input.marketId), eq(errandCategories.key, input.categoryKey), eq(errandCategories.active, true)));
  if (!cat) throw new ErrandError('invalid_category');
  if (input.requiresPurchase && !cat.purchaseAllowed) throw new ErrandError('purchase_not_allowed');
  const { fees } = await marketplaceConfig(tx, input.marketId);

  if (input.priceMinor <= 0n) throw new ErrandError('price_required');
  if (fees.minErrandPriceMinor !== null && input.priceMinor < fees.minErrandPriceMinor) throw new ErrandError('price_below_minimum', { min: fees.minErrandPriceMinor });
  if (input.priority && !fees.priorityFeeBps) throw new ErrandError('priority_unavailable');
  const items = input.requiresPurchase ? input.items : [];
  if (input.requiresPurchase && items.length === 0) throw new ErrandError('items_required');
  const itemEstimate = items.reduce((s, i) => s + i.estUnitPriceMinor * BigInt(i.qty), 0n);
  if (fees.maxItemCostMinor !== null && itemEstimate > fees.maxItemCostMinor) throw new ErrandError('items_over_cap', { max: fees.maxItemCostMinor });
  if (!input.stops.some((s) => s.kind === 'dropoff')) throw new ErrandError('dropoff_required');
  // Q10: Runners see the title, details and item names before they're hired, so no contact details there.
  // (Each stop has its own contact-phone field, which stays private until the errand is paid for.)
  const [mk] = await tx.select({ regions: markets.phoneRegions }).from(markets).where(eq(markets.id, input.marketId));
  for (const [field, text] of [['title', input.title], ['description', input.description], ['items', items.map((i) => i.name).join('\n')]] as const) {
    const kinds = findContactDetails(text, mk!.regions);
    if (kinds.length) throw new ErrandError('contact_details', { field, kinds });
  }
  if (input.windowKind === 'by_time') {
    const w = input.windowEnd?.getTime() ?? 0;
    if (w < now.getTime() + 15 * 60_000 || w > now.getTime() + 30 * 86_400_000) throw new ErrandError('invalid_window');
  }

  if (input.offerFirstTo) await checkOfferFirstTo(tx, input.customerId, input.offerFirstTo);
  if (input.businessAccountId) {
    await requireBusinessLimits(tx, { userId: input.customerId, marketId: input.marketId, businessId: input.businessAccountId,
      valueMinor: errandValue(input.priceMinor, itemEstimate), publishing: input.publish, now });
  }

  const areas = await tx.select().from(serviceAreas).where(and(eq(serviceAreas.marketId, input.marketId), eq(serviceAreas.active, true)));
  const placeRows = input.stops.map((s) => {
    const area = areas.find((a) => a.id === s.serviceAreaId);
    if (!area) throw new ErrandError('invalid_area');
    let lat = Number(area.centerLat), lng = Number(area.centerLng), source: StopInput['pinSource'] = 'area_center';
    if (s.lat !== null && s.lng !== null) {
      const p = { lat: s.lat, lng: s.lng };
      if (!isValidLatLng(p)) throw new ErrandError('invalid_pin');
      // The pin must fall inside the chosen service area (we only operate there).
      if (!area.boundary || !pointInGeometry(p, area.boundary as AreaGeometry)) throw new ErrandError('pin_outside_area');
      ({ lat, lng } = p); source = s.pinSource === 'area_center' ? 'map' : s.pinSource;
    }
    return {
      id: uuidv7(), marketId: input.marketId, ownerId: input.customerId, lat: lat.toFixed(6), lng: lng.toFixed(6), pinSource: source,
      serviceAreaId: area.id, landmark: s.landmark, addressText: null, contactName: s.contactName, contactPhoneE164: s.contactPhoneE164,
    };
  });
  return { cat, items, itemEstimate, placeRows };
}

export async function createErrand(db: Db, input: CreateErrandInput, now = new Date()): Promise<PublishOutcome> {
  return asSystem(db, 'errands.create (customer session verified by caller)', async (tx) => {
    const { cat, items, itemEstimate, placeRows } = await prepareErrand(tx, input, now);
    const errandId = uuidv7();
    const origin = placeRows[0]!.serviceAreaId;

    await tx.insert(places).values(placeRows);
    await tx.insert(errands).values({
      id: errandId, marketId: input.marketId, customerId: input.customerId, categoryId: cat.id, title: input.title, description: input.description,
      currency: (await currencyOf(tx, input.marketId)), priceMinor: input.priceMinor, requiresPurchase: input.requiresPurchase, itemEstimateMinor: itemEstimate,
      originServiceAreaId: origin, windowKind: input.windowKind, windowEnd: input.windowKind === 'by_time' ? input.windowEnd : null,
      reservedFor: input.offerFirstTo ?? null, businessAccountId: input.businessAccountId ?? null, scheduleId: input.scheduleId ?? null,
      priority: input.priority ? 'priority' : 'standard',
    });
    await tx.insert(errandStops).values(input.stops.map((s, i) => ({ errandId, seq: i + 1, kind: s.kind, placeId: placeRows[i]!.id, instructions: s.instructions })));
    if (items.length) await tx.insert(errandItems).values(items.map((i) => ({ errandId, name: i.name, qty: i.qty, estUnitPriceMinor: i.estUnitPriceMinor })));
    await attachErrandMedia(tx, input.customerId, errandId, input.mediaIds);
    await recordEvent(tx, errandId, null, 'draft', 'created', 'customer', input.customerId);

    if (!input.publish) return { errandId, status: 'draft' as const, heldForReview: false };
    return publishInTx(tx, errandId, input.customerId, now);
  });
}

export async function publishDraft(db: Db, customerId: string, errandId: string, now = new Date()) {
  return asSystem(db, 'errands.publish (owner checked)', async (tx) => {
    const [e] = await tx.select({ customerId: errands.customerId }).from(errands).where(eq(errands.id, errandId));
    if (!e || e.customerId !== customerId) throw new ErrandError('not_found');
    return publishInTx(tx, errandId, customerId, now);
  });
}

async function publishInTx(tx: Tx, errandId: string, actorId: string, now: Date, opts: { reviewCleared?: boolean } = {}): Promise<PublishOutcome> {
  const [e] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
  if (!e || e.status !== 'draft') throw new ErrandError('not_draft');
  if (e.reviewState === 'pending_review' && !opts.reviewCleared) throw new ErrandError('under_review');
  const items = await tx.select({ name: errandItems.name }).from(errandItems).where(eq(errandItems.errandId, errandId));
  const stops = await tx.select({ instructions: errandStops.instructions, landmark: places.landmark }).from(errandStops)
    .innerJoin(places, eq(places.id, errandStops.placeId)).where(eq(errandStops.errandId, errandId));
  const rules = await tx.select().from(prohibitedItems).where(and(eq(prohibitedItems.marketId, e.marketId), eq(prohibitedItems.active, true)));
  const screen = screenText(
    [e.title, e.description, ...items.map((i) => i.name), ...stops.flatMap((s) => [s.instructions ?? '', s.landmark])],
    rules.map((r) => ({ id: r.id, label: r.label, keywords: r.keywords, action: r.action })),
  );
  if (screen.action === 'block') throw new ErrandError('prohibited', { labels: [...new Set(screen.matches.map((m) => m.label))] });
  // An admin clearance overrides "review" matches, never "block" ones.
  if (screen.action === 'review' && !opts.reviewCleared) {
    await tx.update(errands).set({ reviewState: 'pending_review', reviewNote: screen.matches.map((m) => m.label).join(', ') }).where(eq(errands.id, errandId));
    await recordEvent(tx, errandId, 'draft', 'draft', 'held_for_review', 'system', null, { matches: screen.matches });
    return { errandId, status: 'draft', heldForReview: true };
  }
  // Business accounts (18): the poster must still be allowed to post for the team, within its limits.
  if (e.businessAccountId) {
    const r = await checkPostFor(tx, { userId: e.customerId, marketId: e.marketId, businessId: e.businessAccountId, valueMinor: errandValue(e.priceMinor, e.itemEstimateMinor), publishing: true, errandId: e.id, now });
    if (!r.ok) {
      // Cleared by an admin but no longer fits the team's limits: it stays a draft the customer can change.
      if (opts.reviewCleared) return { errandId, status: 'draft', heldForReview: false };
      throw new ErrandError(`business_${r.reason}`);
    }
  }
  const { fees } = await marketplaceConfig(tx, e.marketId);
  // Priority (28): the market may have stopped offering it since the draft was made.
  if (e.priority === 'priority' && !fees.priorityFeeBps) {
    if (opts.reviewCleared) return { errandId, status: 'draft', heldForReview: false };
    throw new ErrandError('priority_unavailable');
  }
  const byExpiry = new Date(now.getTime() + fees.errandDefaultExpiryHours * 3_600_000);
  const expiresAt = e.windowEnd && e.windowEnd < byExpiry ? e.windowEnd : byExpiry;
  // Rehire (17): the saved Runner's head start runs from publishing (a held errand gets it once cleared).
  const hold = e.reservedFor ? { reservedUntil: holdEndsAt(now), reservationEndedAt: null } : {};
  // Price guidance (29): record the range the customer was shown for it, to measure later.
  const shown = await guideAtPublish(tx, errandId, now);
  const guide = shown?.guide;
  await tx.update(errands).set({ status: 'open', publishedAt: now, expiresAt, feeScheduleId: fees.id, version: sql`${errands.version} + 1`, ...hold, ...shown?.columns }).where(eq(errands.id, errandId));
  await recordEvent(tx, errandId, 'draft', 'open', 'published', 'customer', actorId, {
    ...(e.reservedFor ? { offeredFirstTo: e.reservedFor } : {}),
    ...(guide ? { guide: { low: guide.lowMinor.toString(), high: guide.highMinor.toString(), source: guide.source } } : {}),
  });
  return { errandId, status: 'open', heldForReview: false };
}

/** Rehire (17): the Runner must be saved by this customer, verified, active, and neither has blocked the other. */
async function checkOfferFirstTo(tx: Tx, customerId: string, runnerId: string) {
  const ok = (await tx.execute(sql`select 1 from favourite_runners f
    join users u on u.id = f.runner_id and u.status = 'active'
    join runner_profiles rp on rp.user_id = f.runner_id and rp.kyc_status = 'approved'
    join user_roles r on r.user_id = f.runner_id and r.role = 'runner' and r.status = 'active'
    where f.customer_id = ${customerId} and f.runner_id = ${runnerId}`)) as unknown as unknown[];
  if (!ok.length || await isBlockedEitherWay(tx, customerId, runnerId)) throw new ErrandError('saved_runner_unavailable');
}

async function requireBusinessLimits(tx: Tx, input: Parameters<typeof checkPostFor>[1]) {
  const r = await checkPostFor(tx, input);
  if (!r.ok) throw new ErrandError(`business_${r.reason}`);
}

async function currencyOf(tx: Tx, marketId: string) {
  const r = (await tx.execute(sql`select currency_code from markets where id = ${marketId}`)) as unknown as { currency_code: string }[];
  return r[0]!.currency_code;
}

export async function recordEvent(tx: Tx, errandId: string, from: ErrandStatus | null, to: ErrandStatus, name: string,
  actorType: 'customer' | 'runner' | 'admin' | 'system' | 'provider', actorId: string | null, data: Record<string, unknown> = {}) {
  await tx.insert(errandEvents).values({ errandId, fromStatus: from, toStatus: to, event: name, actorType, actorId, data });
}

/** Customer raises/lowers the price while nobody has accepted (optimistic version check). */
export async function editPrice(db: Db, customerId: string, errandId: string, priceMinor: bigint, expectedVersion: number, opts: { via?: 'price_nudge' } = {}) {
  return asSystem(db, 'errands.editPrice (owner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
    if (!e || e.customerId !== customerId) throw new ErrandError('not_found');
    if (e.status !== 'open' && e.status !== 'draft') throw new ErrandError('price_locked');
    if (await holdsPayment(tx, e.id)) throw new ErrandError('price_locked'); // reopened after payment: the paid price stands
    if (e.version !== expectedVersion) throw new ErrandError('stale');
    const { fees } = await marketplaceConfig(tx, e.marketId);
    if (priceMinor <= 0n) throw new ErrandError('price_required');
    if (fees.minErrandPriceMinor !== null && priceMinor < fees.minErrandPriceMinor) throw new ErrandError('price_below_minimum', { min: fees.minErrandPriceMinor });
    if (e.businessAccountId) {
      await requireBusinessLimits(tx, { userId: e.customerId, marketId: e.marketId, businessId: e.businessAccountId,
        valueMinor: errandValue(priceMinor, e.itemEstimateMinor), publishing: e.status === 'open', errandId: e.id, now: new Date() });
    }
    await tx.update(errands).set({ priceMinor, version: e.version + 1 }).where(eq(errands.id, errandId));
    await recordEvent(tx, errandId, e.status, e.status, 'price_changed', 'customer', customerId, { from: e.priceMinor.toString(), to: priceMinor.toString(), ...(opts.via ? { via: opts.via } : {}) });
    return { version: e.version + 1 };
  });
}

// ── Accept (first eligible Runner wins) ──────────────────────────────────────
export async function acceptErrand(db: Db, runnerId: string, errandId: string, expectedPriceMinor: bigint, now = new Date()) {
  return asSystem(db, 'errands.accept (runner session verified by caller)', async (tx) => {
    // Row lock serialises concurrent accepts; the loser sees status != open.
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
    if (!e) throw new ErrandError('not_found');
    const [u] = await tx.select({ marketId: users.marketId, status: users.status }).from(users).where(eq(users.id, runnerId)).for('share'); // see createErrand
    const [rp] = await tx.select({ kyc: runnerProfiles.kycStatus }).from(runnerProfiles).where(eq(runnerProfiles.userId, runnerId));
    const [role] = await tx.select().from(userRoles).where(and(eq(userRoles.userId, runnerId), eq(userRoles.role, 'runner'), eq(userRoles.status, 'active')));
    const [{ n }] = (await tx.execute(sql`select count(*)::int as n from errands where runner_id = ${runnerId} and status in (${sql.join(ACTIVE_RUNNER_STATUSES.map((s) => sql`${s}::errand_status`), sql`, `)})`)) as unknown as [{ n: number }];
    const blocked = await isBlockedEitherWay(tx, runnerId, e.customerId);
    const { rules } = await marketplaceConfig(tx, e.marketId);
    const check = checkAccept({
      errand: { status: e.status, marketId: e.marketId, customerId: e.customerId, reviewState: e.reviewState },
      runner: { id: runnerId, marketId: u?.marketId ?? '', kycStatus: rp?.kyc ?? 'none', hasRunnerRole: !!role && u?.status === 'active', activeCount: n },
      maxConcurrent: rules.maxConcurrentErrands, blocked, heldForSomeoneElse: heldForSomeoneElse(e, runnerId, now),
    });
    if (!check.ok) throw new ErrandError(check.reason);
    // The price the Runner saw must still be the price (customer may have just edited it).
    if (e.priceMinor !== expectedPriceMinor) throw new ErrandError('price_changed', { price: e.priceMinor });

    const offerId = uuidv7();
    await tx.insert(offers).values({ id: offerId, marketId: e.marketId, errandId, runnerId, kind: 'accept_price', amountMinor: e.priceMinor, currency: e.currency, status: 'accepted' });
    const rehired = reservationActive(e, now) && e.reservedFor === runnerId;
    await tx.update(errands).set({ status: 'offer_accepted', runnerId, acceptedOfferId: offerId, acceptedAt: now, version: e.version + 1, ...(rehired ? { reservationEndedAt: now } : {}) }).where(eq(errands.id, errandId));
    await recordEvent(tx, errandId, 'open', 'offer_accepted', 'runner_accepted', 'runner', runnerId, { price: e.priceMinor.toString(), ...(rehired ? { rehired: true } : {}) });
    // Reopened after its first Runner backed out (Q6): the customer has already paid, so it's funded straight away.
    const prepaid = await holdsPayment(tx, errandId);
    if (prepaid) {
      await tx.update(errands).set({ status: 'funded', fundedAt: now, version: e.version + 2 }).where(eq(errands.id, errandId));
      await recordEvent(tx, errandId, 'offer_accepted', 'funded', 'payment_confirmed', 'system', null, { reason: 'already_paid' });
    }
    // Threads with other Runners become read-only; make sure the chosen Runner has one.
    await tx.update(conversations).set({ status: 'read_only' }).where(and(eq(conversations.errandId, errandId), ne(conversations.runnerId, runnerId)));
    await tx.insert(conversations).values({ id: uuidv7(), marketId: e.marketId, errandId, customerId: e.customerId, runnerId }).onConflictDoNothing();
    const others = await tx.select({ runnerId: conversations.runnerId }).from(conversations).where(and(eq(conversations.errandId, errandId), ne(conversations.runnerId, runnerId)));
    return { errandId, runnerId, customerId: e.customerId, marketId: e.marketId, title: e.title, otherRunnerIds: others.map((o) => o.runnerId), prepaid };
  });
}

/** Does this errand still hold the customer's money? (Ledger truth: its escrow account balance > 0.) */
export async function holdsPayment(tx: DbLike, errandId: string) {
  const r = (await tx.execute(sql`select coalesce(sum(balance), 0) > 0 as held from ledger_balances
    where purpose = 'customer_escrow' and owner_type = 'errand' and owner_id = ${errandId}`)) as unknown as [{ held: boolean }];
  return r[0].held;
}

export async function isBlockedEitherWay(tx: DbLike, a: string, b: string) {
  const rows = await tx.select({ x: blocks.blockerId }).from(blocks)
    .where(or(and(eq(blocks.blockerId, a), eq(blocks.blockedId, b)), and(eq(blocks.blockerId, b), eq(blocks.blockedId, a)))).limit(1);
  return rows.length > 0;
}

// ── Expiry (Inngest cron + backstop route) ───────────────────────────────────
export async function expireDueErrands(db: Db, now = new Date()) {
  return asSystem(db, 'errands.expire sweeper', async (tx) => {
    const due = await tx.update(errands).set({ status: 'expired', version: sql`${errands.version} + 1` })
      .where(and(eq(errands.status, 'open'), lte(errands.expiresAt, now)))
      .returning({ id: errands.id, customerId: errands.customerId, marketId: errands.marketId, title: errands.title });
    for (const d of due) {
      await recordEvent(tx, d.id, 'open', 'expired', 'expired', 'system', null);
      await tx.update(conversations).set({ status: 'read_only' }).where(eq(conversations.errandId, d.id));
    }
    return due;
  });
}

// ── Admin review of errands held by prohibited-item screening ───────────────
export async function reviewHeldErrand(db: Db, input: { adminId: string; adminScope: 'all' | string[]; errandId: string; decision: 'clear' | 'reject'; note: string | null }, now = new Date()) {
  return asSystem(db, 'errands.review (admin, scope checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
    if (!e || e.reviewState !== 'pending_review') throw new ErrandError('not_found');
    if (input.adminScope !== 'all' && !input.adminScope.includes(e.marketId)) throw new ErrandError('out_of_scope');
    if (input.decision === 'reject') {
      await tx.update(errands).set({ reviewState: 'rejected', reviewNote: input.note, status: 'cancelled', cancelledAt: now, cancelledBy: input.adminId, cancelReasonCode: 'prohibited' }).where(eq(errands.id, e.id));
      await recordEvent(tx, e.id, 'draft', 'cancelled', 'review_rejected', 'admin', input.adminId, { note: input.note });
    } else {
      await tx.update(errands).set({ reviewState: 'cleared' }).where(eq(errands.id, e.id));
      await recordEvent(tx, e.id, 'draft', 'draft', 'review_cleared', 'admin', input.adminId, { note: input.note });
      await publishInTx(tx, e.id, input.adminId, now, { reviewCleared: true });
    }
    await tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
      values (${input.adminId}, ${e.marketId}, ${'errand.review_' + input.decision}, 'errand', ${e.id}, ${JSON.stringify({ note: input.note })}::jsonb)`);
    return { customerId: e.customerId, marketId: e.marketId, title: e.title, decision: input.decision };
  });
}

// ── Reads ────────────────────────────────────────────────────────────────────
/** Customer's own errands (RLS). */
export async function listCustomerErrands(db: Db, claims: JwtClaims) {
  return asUser(db, claims, (tx) => tx.select({
    id: errands.id, title: errands.title, status: errands.status, reviewState: errands.reviewState, priceMinor: errands.priceMinor,
    currency: errands.currency, createdAt: errands.createdAt, publishedAt: errands.publishedAt, expiresAt: errands.expiresAt,
  }).from(errands).where(eq(errands.customerId, claims.sub)).orderBy(desc(errands.createdAt)).limit(100));
}

/** Full errand for a participant (customer, assigned Runner, admin). Exact places only where RLS allows. */
export async function getErrandForParticipant(db: Db, claims: JwtClaims, errandId: string) {
  return asUser(db, claims, async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId));
    if (!e) return null;
    const stops = await tx.select({ seq: errandStops.seq, kind: errandStops.kind, instructions: errandStops.instructions, placeId: errandStops.placeId })
      .from(errandStops).where(eq(errandStops.errandId, errandId)).orderBy(asc(errandStops.seq));
    const visiblePlaces = stops.length ? await tx.select().from(places).where(inArray(places.id, stops.map((s) => s.placeId))) : [];
    const items = await tx.select().from(errandItems).where(eq(errandItems.errandId, errandId));
    const photos = await tx.select({ id: media.id, width: media.width, height: media.height }).from(media).where(and(eq(media.errandId, errandId), eq(media.kind, 'errand_reference'), isNull(media.removedAt)));
    const events = await tx.select().from(errandEvents).where(eq(errandEvents.errandId, errandId)).orderBy(asc(errandEvents.at));
    const [cat] = await tx.select({ key: errandCategories.key, nameKey: errandCategories.nameKey }).from(errandCategories).where(eq(errandCategories.id, e.categoryId));
    return { errand: e, category: cat!, stops, places: visiblePlaces, items, photos, events };
  });
}

/** Area names per stop — safe to show anyone who can see the errand (no pins, no contacts). */
export async function stopAreas(db: Db, errandId: string) {
  return asSystem(db, 'errands.stopAreas (area names only)', (tx) => tx.select({ seq: errandStops.seq, kind: errandStops.kind, areaId: serviceAreas.id, areaName: serviceAreas.name })
    .from(errandStops).innerJoin(places, eq(places.id, errandStops.placeId)).innerJoin(serviceAreas, eq(serviceAreas.id, places.serviceAreaId))
    .where(eq(errandStops.errandId, errandId)).orderBy(asc(errandStops.seq)));
}

export type OpenErrandCard = {
  id: string; title: string; categoryKey: string; categoryNameKey: string; priceMinor: bigint; currency: string; requiresPurchase: boolean;
  itemEstimateMinor: bigint; windowKind: string; windowEnd: Date | null; publishedAt: Date | null; expiresAt: Date | null; areaNames: LocalizedText[];
  /** Rehire (17): the customer asked for this Runner first, until `offeredUntil`. */
  offeredToMe: boolean; offeredUntil: Date | null;
  /** Priority errands (28): urgent, and what the priority fee adds to the Runner's pay (0 if standard). */
  priority: boolean; priorityFeeMinor: bigint;
};

/**
 * Runner marketplace: OPEN errands in the Runner's market, safe columns only (no pins, landmarks,
 * contacts, customer identity). Filtered by the Runner's service areas unless `allAreas`.
 * Caller must have verified the Runner (approved KYC).
 */
export async function browseOpenErrands(db: Db, runnerId: string, opts: {
  marketId: string; allAreas: boolean; categoryKey?: string | null; limit?: number; before?: Date | null;
  /** Priority errands (28): only urgent ones, or only standard ones. Absent: both, urgent first. */
  priority?: 'only' | 'exclude';
}): Promise<OpenErrandCard[]> {
  return asSystem(db, 'errands.browse (safe projection for verified runner)', async (tx) => {
    const myAreas = (await tx.select({ id: runnerServiceAreas.serviceAreaId }).from(runnerServiceAreas).where(eq(runnerServiceAreas.userId, runnerId))).map((a) => a.id);
    const blockedIds = (await tx.select({ a: blocks.blockerId, b: blocks.blockedId }).from(blocks).where(or(eq(blocks.blockerId, runnerId), eq(blocks.blockedId, runnerId))))
      .map((r) => (r.a === runnerId ? r.b : r.a));
    const conds = [eq(errands.marketId, opts.marketId), eq(errands.status, 'open'), ne(errands.customerId, runnerId)];
    // Rehire (17): an errand held for a saved Runner is theirs alone until the hold ends.
    // coalesce: with no reservation this is NULL, and NULLs sort first in DESC, ahead of the Runner's own.
    const forMe = sql`coalesce(${errands.reservedFor} = ${runnerId} and ${errands.reservationEndedAt} is null and ${errands.reservedUntil} > now(), false)`;
    conds.push(sql`(${errands.reservedFor} is null or ${errands.reservationEndedAt} is not null or ${errands.reservedUntil} <= now() or ${errands.reservedFor} = ${runnerId})`);
    if (blockedIds.length) conds.push(sql`${errands.customerId} not in (${sql.join(blockedIds.map((id) => sql`${id}`), sql`, `)})`);
    if (opts.categoryKey) conds.push(eq(errandCategories.key, opts.categoryKey));
    if (opts.before) conds.push(sql`${errands.publishedAt} < ${opts.before.toISOString()}`);
    if (opts.priority) conds.push(eq(errands.priority, opts.priority === 'only' ? 'priority' : 'standard'));
    if (!opts.allAreas) {
      if (!myAreas.length) conds.push(forMe);
      else conds.push(sql`(${forMe} or exists (select 1 from errand_stops s join places p on p.id = s.place_id where s.errand_id = ${errands.id} and p.service_area_id in (${sql.join(myAreas.map((id) => sql`${id}`), sql`, `)})))`);
    }
    const rows = await tx.select({
      id: errands.id, title: errands.title, categoryKey: errandCategories.key, categoryNameKey: errandCategories.nameKey, priceMinor: errands.priceMinor,
      currency: errands.currency, requiresPurchase: errands.requiresPurchase, itemEstimateMinor: errands.itemEstimateMinor, windowKind: errands.windowKind,
      windowEnd: errands.windowEnd, publishedAt: errands.publishedAt, expiresAt: errands.expiresAt,
      offeredToMe: sql<boolean>`${forMe}`, offeredUntil: errands.reservedUntil,
      priority: errands.priority, priorityFeeBps: marketFeeSchedules.priorityFeeBps, rounding: markets.roundingMode,
    }).from(errands).innerJoin(errandCategories, eq(errandCategories.id, errands.categoryId))
      .innerJoin(markets, eq(markets.id, errands.marketId)).leftJoin(marketFeeSchedules, eq(marketFeeSchedules.id, errands.feeScheduleId))
      .where(and(...conds)).orderBy(desc(forMe), sql`${errands.priority} = 'priority' desc`, desc(errands.publishedAt)).limit(Math.min(opts.limit ?? 20, 50));
    const areaRows = rows.length ? await tx.select({ errandId: errandStops.errandId, areaId: serviceAreas.id, name: serviceAreas.name }).from(errandStops)
      .innerJoin(places, eq(places.id, errandStops.placeId)).innerJoin(serviceAreas, eq(serviceAreas.id, places.serviceAreaId))
      .where(inArray(errandStops.errandId, rows.map((r) => r.id))).orderBy(asc(errandStops.seq)) : [];
    return rows.map((r) => {
      const mine = areaRows.filter((a) => a.errandId === r.id);
      const { priorityFeeBps, rounding, ...card } = r;
      const priority = r.priority === 'priority';
      return { ...card, priority, priorityFeeMinor: priority ? priorityFee(r.priceMinor, { priorityFeeBps }, rounding as RoundingMode) : 0n,
        offeredToMe: !!r.offeredToMe, offeredUntil: r.offeredToMe ? r.offeredUntil : null, areaNames: mine.filter((a, i) => mine.findIndex((b) => b.areaId === a.areaId) === i).map((a) => a.name) };
    });
  });
}

/** One open errand as a Runner sees it before accepting: safe fields + description, items and photo ids. */
export async function openErrandForRunner(db: Db, runnerId: string, marketId: string, errandId: string) {
  const [card] = (await browseOpenErrands(db, runnerId, { marketId, allAreas: true, limit: 50 })).filter((c) => c.id === errandId);
  if (!card) return null;
  return asSystem(db, 'errands.openForRunner (safe projection)', async (tx) => {
    const [e] = await tx.select({ description: errands.description, version: errands.version, feeScheduleId: errands.feeScheduleId }).from(errands).where(eq(errands.id, errandId));
    const items = await tx.select({ name: errandItems.name, qty: errandItems.qty, estUnitPriceMinor: errandItems.estUnitPriceMinor }).from(errandItems).where(eq(errandItems.errandId, errandId));
    const photos = await tx.select({ id: media.id }).from(media).where(and(eq(media.errandId, errandId), eq(media.kind, 'errand_reference'), isNull(media.removedAt)));
    const kinds = await tx.select({ kind: errandStops.kind, name: serviceAreas.name }).from(errandStops)
      .innerJoin(places, eq(places.id, errandStops.placeId)).innerJoin(serviceAreas, eq(serviceAreas.id, places.serviceAreaId))
      .where(eq(errandStops.errandId, errandId)).orderBy(asc(errandStops.seq));
    return { ...card, description: e!.description, feeScheduleId: e!.feeScheduleId, items, photoIds: photos.map((p) => p.id), stops: kinds };
  });
}

/** Errands this Runner has accepted (RLS: runner_id = me). */
export async function listRunnerJobs(db: Db, claims: JwtClaims) {
  return asUser(db, claims, (tx) => tx.select({
    id: errands.id, title: errands.title, status: errands.status, priceMinor: errands.priceMinor, currency: errands.currency, acceptedAt: errands.acceptedAt,
  }).from(errands).where(eq(errands.runnerId, claims.sub)).orderBy(desc(errands.acceptedAt)).limit(100));
}

/** Held errands for admins (pending prohibited-item review). */
export async function listHeldErrands(db: Db, claims: JwtClaims) {
  return asUser(db, claims, (tx) => tx.select({
    id: errands.id, title: errands.title, description: errands.description, marketId: errands.marketId, reviewNote: errands.reviewNote, createdAt: errands.createdAt,
  }).from(errands).where(eq(errands.reviewState, 'pending_review')).orderBy(asc(errands.createdAt)));
}

/** Approved Runners serving any of these areas (for "new errand near you" notifications). */
export async function runnersForAreas(db: Db, marketId: string, areaIds: string[], excludeUserId: string, cap = 200) {
  if (!areaIds.length) return [];
  return asSystem(db, 'errands.runnersForAreas', async (tx) => {
    const rows = await tx.selectDistinct({ userId: runnerServiceAreas.userId }).from(runnerServiceAreas)
      .innerJoin(runnerProfiles, eq(runnerProfiles.userId, runnerServiceAreas.userId))
      .innerJoin(users, eq(users.id, runnerServiceAreas.userId))
      .where(and(inArray(runnerServiceAreas.serviceAreaId, areaIds), eq(runnerProfiles.kycStatus, 'approved'), eq(runnerProfiles.marketId, marketId),
        eq(users.status, 'active'), ne(runnerServiceAreas.userId, excludeUserId)))
      .limit(cap);
    const blockedIds = new Set((await tx.select({ a: blocks.blockerId, b: blocks.blockedId }).from(blocks)
      .where(or(eq(blocks.blockerId, excludeUserId), eq(blocks.blockedId, excludeUserId)))).flatMap((r) => [r.a, r.b]));
    return rows.map((r) => r.userId).filter((id) => !blockedIds.has(id));
  });
}

export async function areasWithBoundaries(db: DbLike, marketId: string) {
  const rows = await db.select().from(serviceAreas).where(and(eq(serviceAreas.marketId, marketId), eq(serviceAreas.active, true))).orderBy(asc(serviceAreas.sort));
  return rows.map((a) => ({ id: a.id, slug: a.slug, name: a.name, center: { lat: Number(a.centerLat), lng: Number(a.centerLng) }, boundary: a.boundary as AreaGeometry | null, boundaryStatus: a.boundaryStatus }));
}
export { areaContaining };

/** Fee schedule as the pricing domain expects it (a specific version, or the market's current one). */
export async function feeScheduleFor(db: DbLike, marketId: string, scheduleId: string | null) {
  const [row] = scheduleId
    ? await db.select().from(marketFeeSchedules).where(eq(marketFeeSchedules.id, scheduleId))
    : await db.select().from(marketFeeSchedules).where(and(eq(marketFeeSchedules.marketId, marketId), isNull(marketFeeSchedules.effectiveTo)));
  if (!row) throw new Error('fee schedule not found');
  return {
    id: row.id, commissionBps: row.commissionBps, serviceFeeBps: row.serviceFeeBps, serviceFeeFixedMinor: row.serviceFeeFixedMinor,
    serviceFeeMinMinor: row.serviceFeeMinMinor, serviceFeeMaxMinor: row.serviceFeeMaxMinor, cancellationFeeMinor: row.cancellationFeeMinor,
    priorityFeeBps: row.priorityFeeBps,
  };
}
