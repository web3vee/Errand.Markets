import { and, desc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { errandSchedules, markets } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { createErrand, ErrandError, validateErrandInput, type CreateErrandInput, type PublishOutcome, type StopInput } from '../errands/service';
import { cleanWeekdays, firstRunAllowed, isLocalDate, isLocalTime, isWindowChoice, MAX_SCHEDULES, MIN_LEAD_MINUTES, nextRun, REMIND_BEFORE_MINUTES, reminderDue, runDecision, type Rule } from './domain/schedule';

/**
 * Scheduled and recurring errands (docs/architecture/19). A schedule is an errand template plus when to
 * post it. The sweep claims each due run, then posts it through createErrand, so prices, limits,
 * screening and team budgets are checked at that moment like any other errand.
 */

export class ScheduleError extends Error {
  constructor(public readonly code: 'not_found' | 'invalid_time' | 'invalid_days' | 'invalid_until' | 'invalid_window' | 'no_runs' | 'too_many' | 'ended' | 'not_paused' | 'not_active' | 'invalid_title' | 'invalid_stops' | 'invalid_items' | 'invalid_runner') { super(code); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What to post each time. Money as strings (JSON). No photos: they belong to one errand. */
export type ScheduleTemplate = {
  categoryKey: string; title: string; description: string; priceMinor: string; requiresPurchase: boolean;
  items: { name: string; qty: number; estUnitPriceMinor: string }[]; stops: StopInput[];
  /** Must be done within this many minutes of being posted; null = as soon as possible. */
  windowMinutes: number | null;
  /** Rehire (17): offered first to this saved Runner each time (to everyone if they can't be). */
  offerFirstTo: string | null;
  /** Priority errands (28). Absent in templates saved before priority existed. */
  priority?: boolean;
};
export type TemplateInput = Omit<CreateErrandInput, 'customerId' | 'marketId' | 'windowKind' | 'windowEnd' | 'mediaIds' | 'publish' | 'businessAccountId' | 'scheduleId'> & { windowMinutes: number | null };
export type RuleInput = { kind: 'once'; at: Date } | { kind: 'weekly'; weekdays: unknown; localTime: unknown; untilDate: unknown };

type Row = typeof errandSchedules.$inferSelect;

export function ruleOf(s: Pick<Row, 'kind' | 'firstRunAt' | 'weekdays' | 'localTime' | 'untilDate'>, timeZone: string): Rule {
  return s.kind === 'once'
    ? { kind: 'once', at: s.firstRunAt }
    : { kind: 'weekly', weekdays: s.weekdays ?? [], localTime: s.localTime ?? '00:00', untilDate: s.untilDate, timeZone };
}

/** The errand a template becomes when posted at `at`. */
export function errandInputFor(s: Pick<Row, 'id' | 'customerId' | 'marketId' | 'businessAccountId'> & { template: ScheduleTemplate }, at: Date, publish = true): CreateErrandInput {
  const t = s.template;
  return {
    customerId: s.customerId, marketId: s.marketId, categoryKey: t.categoryKey, title: t.title, description: t.description, priceMinor: BigInt(t.priceMinor),
    requiresPurchase: t.requiresPurchase, items: t.items.map((i) => ({ name: i.name, qty: i.qty, estUnitPriceMinor: BigInt(i.estUnitPriceMinor) })),
    stops: t.stops, windowKind: t.windowMinutes ? 'by_time' : 'asap', windowEnd: t.windowMinutes ? new Date(at.getTime() + t.windowMinutes * 60_000) : null,
    mediaIds: [], publish, offerFirstTo: t.offerFirstTo, businessAccountId: s.businessAccountId, scheduleId: s.id, priority: t.priority === true,
  };
}

async function timezoneOf(db: Db | Tx, marketId: string) {
  const [m] = await db.select({ tz: markets.timezone }).from(markets).where(eq(markets.id, marketId));
  return m!.tz;
}

/** Check a rule and work out its first run (at least a few minutes from now). */
function planRule(input: RuleInput, timeZone: string, now: Date): { rule: Rule; first: Date } {
  let rule: Rule;
  if (input.kind === 'once') {
    rule = { kind: 'once', at: input.at };
  } else {
    const weekdays = cleanWeekdays(input.weekdays);
    if (!weekdays) throw new ScheduleError('invalid_days');
    if (!isLocalTime(input.localTime)) throw new ScheduleError('invalid_time');
    const until = input.untilDate === null || input.untilDate === '' || input.untilDate === undefined ? null : input.untilDate;
    if (until !== null && !isLocalDate(until)) throw new ScheduleError('invalid_until');
    rule = { kind: 'weekly', weekdays, localTime: input.localTime, untilDate: until as string | null, timeZone };
  }
  const first = nextRun(rule, new Date(now.getTime() + MIN_LEAD_MINUTES * 60_000 - 1));
  if (!first) throw new ScheduleError(rule.kind === 'once' ? 'invalid_time' : 'no_runs');
  if (!firstRunAllowed(first, now, rule.kind)) throw new ScheduleError('invalid_time');
  return { rule, first };
}

// ── Making one ───────────────────────────────────────────────────────────────
/**
 * Create a schedule. The template is checked now, as if posted at the first run (category, price, items,
 * places, contacts, saved Runner, team and its per-errand cap, prohibited items), so a bad one fails here.
 * Team budgets are checked at each run, since they depend on that month.
 */
export async function createSchedule(db: Db, input: { customerId: string; marketId: string; businessAccountId: string | null; template: TemplateInput; rule: RuleInput }, now = new Date()) {
  if (!isWindowChoice(input.template.windowMinutes)) throw new ScheduleError('invalid_window');
  const { rule, first } = planRule(input.rule, await timezoneOf(db, input.marketId), now);

  const t = input.template;
  const template: ScheduleTemplate = {
    categoryKey: t.categoryKey, title: t.title, description: t.description, priceMinor: t.priceMinor.toString(), requiresPurchase: t.requiresPurchase,
    items: t.requiresPurchase ? t.items.map((i) => ({ name: i.name, qty: i.qty, estUnitPriceMinor: i.estUnitPriceMinor.toString() })) : [],
    stops: t.stops, windowMinutes: t.windowMinutes, offerFirstTo: t.offerFirstTo ?? null, ...(t.priority ? { priority: true } : {}),
  };
  const id = uuidv7();
  // Checked as the first run would be posted (ErrandError on failure). No schedule id yet: nothing is written.
  await validateErrandInput(db, { ...errandInputFor({ id, customerId: input.customerId, marketId: input.marketId, businessAccountId: input.businessAccountId, template }, first, false), scheduleId: null }, first);

  return asSystem(db, 'schedules.create (customer session verified by caller)', async (tx) => {
    const [{ n }] = (await tx.execute(sql`select count(*)::int as n from errand_schedules where customer_id = ${input.customerId} and status <> 'ended'`)) as unknown as [{ n: number }];
    if (n >= MAX_SCHEDULES) throw new ScheduleError('too_many');
    await tx.insert(errandSchedules).values({
      id, marketId: input.marketId, customerId: input.customerId, businessAccountId: input.businessAccountId, title: t.title, template,
      kind: rule.kind, weekdays: rule.kind === 'weekly' ? rule.weekdays : null, localTime: rule.kind === 'weekly' ? rule.localTime : null,
      untilDate: rule.kind === 'weekly' ? rule.untilDate : null, firstRunAt: first, nextRunAt: first, createdAt: now, updatedAt: now,
    });
    return { scheduleId: id, firstRunAt: first };
  });
}

// ── Reading ──────────────────────────────────────────────────────────────────
export type ScheduleView = Omit<Row, 'template'> & { priceMinor: bigint; windowMinutes: number | null };

/** The caller's schedules: live ones first, then ended (RLS: own only). */
export async function listSchedules(db: Db, claims: JwtClaims): Promise<ScheduleView[]> {
  const rows = await asUser(db, claims, (tx) => tx.select().from(errandSchedules).orderBy(sql`${errandSchedules.status} = 'ended'`, desc(errandSchedules.createdAt)).limit(100));
  return rows.map(({ template, ...r }) => {
    const t = template as ScheduleTemplate;
    return { ...r, priceMinor: BigInt(t.priceMinor ?? '0'), windowMinutes: t.windowMinutes ?? null };
  });
}

// ── Changing one ─────────────────────────────────────────────────────────────
async function own(tx: Tx, customerId: string, scheduleId: string): Promise<Row> {
  if (!UUID.test(scheduleId)) throw new ScheduleError('not_found');
  const [s] = await tx.select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId)).for('update');
  if (!s || s.customerId !== customerId) throw new ScheduleError('not_found');
  return s;
}

export async function pauseSchedule(db: Db, customerId: string, scheduleId: string) {
  await asSystem(db, 'schedules.pause (owner)', async (tx) => {
    const s = await own(tx, customerId, scheduleId);
    if (s.status !== 'active') throw new ScheduleError('not_active');
    await tx.update(errandSchedules).set({ status: 'paused' }).where(eq(errandSchedules.id, s.id));
  });
}

/** Resume: runs that fell due while paused are not posted; it carries on from the next one. */
export async function resumeSchedule(db: Db, customerId: string, scheduleId: string, now = new Date()) {
  return asSystem(db, 'schedules.resume (owner)', async (tx) => {
    const s = await own(tx, customerId, scheduleId);
    if (s.status !== 'paused') throw new ScheduleError('not_paused');
    const next = s.nextRunAt && s.nextRunAt.getTime() > now.getTime() + 60_000 ? s.nextRunAt : nextRun(ruleOf(s, await timezoneOf(tx, s.marketId)), new Date(now.getTime() + 60_000));
    await tx.update(errandSchedules).set(next ? { status: 'active', nextRunAt: next } : { status: 'ended', nextRunAt: null }).where(eq(errandSchedules.id, s.id));
    return { nextRunAt: next };
  });
}

/** Skip the next run only. A one-off that's skipped has nothing left, so it ends. */
export async function skipNextRun(db: Db, customerId: string, scheduleId: string) {
  return asSystem(db, 'schedules.skip (owner)', async (tx) => {
    const s = await own(tx, customerId, scheduleId);
    if (s.status === 'ended' || !s.nextRunAt) throw new ScheduleError('ended');
    const next = nextRun(ruleOf(s, await timezoneOf(tx, s.marketId)), s.nextRunAt);
    await tx.update(errandSchedules).set(next ? { nextRunAt: next } : { status: 'ended', nextRunAt: null }).where(eq(errandSchedules.id, s.id));
    return { nextRunAt: next };
  });
}

/**
 * What an edit changes. Title, details, price, time window and the rule are always sent; places, items and
 * the saved Runner are changed only when given (undefined keeps what the schedule has).
 */
export type ScheduleEdit = {
  title: string; description: string; priceMinor: bigint; windowMinutes: number | null; rule: RuleInput;
  stops?: StopInput[];
  requiresPurchase?: boolean; items?: { name: string; qty: number; estUnitPriceMinor: bigint }[];
  /** Rehire (17): offered first to this saved Runner; null for everyone. */
  offerFirstTo?: string | null;
};

/** The fields the edit form shows, for the owner only (RLS). */
export async function scheduleForEdit(db: Db, claims: JwtClaims, scheduleId: string) {
  if (!UUID.test(scheduleId)) return null;
  const [s] = await asUser(db, claims, (tx) => tx.select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId)));
  if (!s || s.status === 'ended') return null;
  const { template, ...rest } = s;
  return { ...rest, template: template as ScheduleTemplate };
}

/**
 * Edit a schedule in place: what's posted (title, details, price, time window, places, items, the saved
 * Runner) and when. Its kind (once or weekly), category and team stay as they are. The template is checked
 * again as for a new schedule, and the next run is worked out afresh from now. A paused schedule stays
 * paused. Errands it already posted don't change.
 */
export async function updateSchedule(db: Db, customerId: string, scheduleId: string, edit: ScheduleEdit, now = new Date()) {
  if (!isWindowChoice(edit.windowMinutes)) throw new ScheduleError('invalid_window');
  // Same limits as the post form (its schema checks them there).
  if (edit.title.trim().length < 3 || edit.title.trim().length > 80 || edit.description.length > 2000) throw new ScheduleError('invalid_title');
  if (edit.stops && (edit.stops.length < 1 || edit.stops.length > 3)) throw new ScheduleError('invalid_stops');
  if (edit.items && (edit.items.length > 30 || edit.items.some((i) => !i.name.trim() || i.name.length > 80 || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 999 || i.estUnitPriceMinor < 0n))) {
    throw new ScheduleError('invalid_items');
  }
  if (edit.offerFirstTo && !UUID.test(edit.offerFirstTo)) throw new ScheduleError('invalid_runner');
  const current = await asSystem(db, 'schedules.update read (owner)', (tx) => own(tx, customerId, scheduleId));
  if (current.status === 'ended') throw new ScheduleError('ended');
  if (edit.rule.kind !== current.kind) throw new ScheduleError('invalid_time');
  const { rule, first } = planRule(edit.rule, await timezoneOf(db, current.marketId), now);
  const was = current.template as ScheduleTemplate;
  const requiresPurchase = edit.requiresPurchase ?? was.requiresPurchase;
  const template: ScheduleTemplate = {
    ...was, title: edit.title, description: edit.description, priceMinor: edit.priceMinor.toString(), windowMinutes: edit.windowMinutes,
    requiresPurchase,
    items: !requiresPurchase ? [] : edit.items ? edit.items.map((i) => ({ name: i.name.trim(), qty: i.qty, estUnitPriceMinor: i.estUnitPriceMinor.toString() })) : was.items,
    stops: edit.stops ?? was.stops,
    offerFirstTo: edit.offerFirstTo === undefined ? was.offerFirstTo : edit.offerFirstTo,
  };
  const input = { ...errandInputFor({ ...current, template }, first, false), scheduleId: null };
  try {
    await validateErrandInput(db, input, first);
  } catch (e) {
    // A saved Runner the schedule already had who can't take errands right now: kept, as each run falls back to
    // everyone (Q44). Choosing one who's unavailable is refused.
    if (!(e instanceof ErrandError) || e.code !== 'saved_runner_unavailable' || template.offerFirstTo !== was.offerFirstTo) throw e;
    await validateErrandInput(db, { ...input, offerFirstTo: null }, first);
  }
  return asSystem(db, 'schedules.update (owner)', async (tx) => {
    const s = await own(tx, customerId, scheduleId);
    if (s.status === 'ended') throw new ScheduleError('ended');
    await tx.update(errandSchedules).set({
      title: edit.title, template, nextRunAt: first, updatedAt: now,
      ...(rule.kind === 'once' ? { firstRunAt: first } : { weekdays: rule.weekdays, localTime: rule.localTime, untilDate: rule.untilDate }),
    }).where(eq(errandSchedules.id, s.id));
    return { nextRunAt: first };
  });
}

/** Stop for good. Errands it already posted carry on. */
export async function stopSchedule(db: Db, customerId: string, scheduleId: string) {
  await asSystem(db, 'schedules.stop (owner)', async (tx) => {
    const s = await own(tx, customerId, scheduleId);
    if (s.status === 'ended') return;
    await tx.update(errandSchedules).set({ status: 'ended', nextRunAt: null }).where(eq(errandSchedules.id, s.id));
  });
}

// ── The sweep ────────────────────────────────────────────────────────────────
export type ClaimedRun = { schedule: Row & { template: ScheduleTemplate }; dueAt: Date; decision: 'post' | 'missed'; ended: boolean };

/**
 * Claim every due run (`only`: limit to these schedules, for tests): move each schedule on to its following run (or end it) in one transaction,
 * before anything is posted. A crash after this loses one run rather than posting it twice.
 */
export async function claimDueRuns(db: Db, now = new Date(), only?: string[]): Promise<ClaimedRun[]> {
  return asSystem(db, 'schedules.claimDueRuns (sweep)', async (tx) => {
    const due = await tx.select().from(errandSchedules)
      .where(and(eq(errandSchedules.status, 'active'), lte(errandSchedules.nextRunAt, now), only ? inArray(errandSchedules.id, only) : undefined))
      .orderBy(errandSchedules.nextRunAt).for('update', { skipLocked: true }).limit(100);
    const out: ClaimedRun[] = [];
    const zones = new Map<string, string>();
    for (const s of due) {
      if (!zones.has(s.marketId)) zones.set(s.marketId, await timezoneOf(tx, s.marketId));
      const dueAt = s.nextRunAt!;
      const decision = runDecision(dueAt, now);
      // Never posts a backlog: the following run is the first one after now.
      const next = nextRun(ruleOf(s, zones.get(s.marketId)!), now);
      await tx.update(errandSchedules).set({
        nextRunAt: next, status: next ? 'active' : 'ended', lastRunAt: dueAt,
        ...(decision === 'missed' ? { lastSkipReason: 'missed', lastErrandId: null } : {}),
      }).where(eq(errandSchedules.id, s.id));
      out.push({ schedule: { ...s, template: s.template as ScheduleTemplate }, dueAt, decision, ended: !next });
    }
    return out;
  });
}

/** Reasons a run can't ever succeed again: the schedule ends rather than failing every week. */
const FATAL = new Set(['account_not_allowed', 'business_not_allowed', 'invalid_category', 'invalid_area']);

export type RunResult = { ok: true; outcome: PublishOutcome; offeredToSavedRunner: boolean } | { ok: false; reason: string; ended: boolean };

/** Post one claimed run as an ordinary errand and record how it went. */
export async function postRun(db: Db, run: ClaimedRun, now = new Date()): Promise<RunResult> {
  const s = run.schedule;
  let result: RunResult;
  try {
    let input = errandInputFor(s, now);
    let offered = !!input.offerFirstTo;
    let outcome: PublishOutcome;
    try {
      outcome = await createErrand(db, input, now);
    } catch (e) {
      // The saved Runner can't take errands right now: offer it to everyone instead of skipping.
      if (!(e instanceof ErrandError) || e.code !== 'saved_runner_unavailable') throw e;
      input = { ...input, offerFirstTo: null };
      offered = false;
      outcome = await createErrand(db, input, now);
    }
    result = { ok: true, outcome, offeredToSavedRunner: offered };
  } catch (e) {
    if (!(e instanceof ErrandError)) throw e;
    result = { ok: false, reason: e.code, ended: FATAL.has(e.code) };
  }
  await asSystem(db, 'schedules.recordRun (sweep)', async (tx) => {
    if (result.ok) {
      await tx.update(errandSchedules).set({ runs: sql`${errandSchedules.runs} + 1`, lastErrandId: result.outcome.errandId, lastSkipReason: null }).where(eq(errandSchedules.id, s.id));
    } else {
      await tx.update(errandSchedules).set({ lastErrandId: null, lastSkipReason: result.reason, ...(result.ended ? { status: 'ended', nextRunAt: null } : {}) }).where(eq(errandSchedules.id, s.id));
    }
  });
  return result;
}

export type Reminder = { scheduleId: string; customerId: string; marketId: string; title: string; dueAt: Date };

/** Runs due within the hour whose poster hasn't been reminded yet. Marks them reminded. */
export async function remindersDue(db: Db, now = new Date(), only?: string[]): Promise<Reminder[]> {
  return asSystem(db, 'schedules.remindersDue (sweep)', async (tx) => {
    const soon = await tx.select().from(errandSchedules).where(and(
      eq(errandSchedules.status, 'active'), gt(errandSchedules.nextRunAt, now), lte(errandSchedules.nextRunAt, new Date(now.getTime() + REMIND_BEFORE_MINUTES * 60_000)),
      only ? inArray(errandSchedules.id, only) : undefined,
    )).for('update', { skipLocked: true }).limit(200);
    const out: Reminder[] = [];
    for (const s of soon) {
      if (!reminderDue({ nextRunAt: s.nextRunAt!, remindedFor: s.remindedFor, createdAt: s.createdAt }, now)) continue;
      await tx.update(errandSchedules).set({ remindedFor: s.nextRunAt }).where(eq(errandSchedules.id, s.id));
      out.push({ scheduleId: s.id, customerId: s.customerId, marketId: s.marketId, title: s.title, dueAt: s.nextRunAt! });
    }
    return out;
  });
}

// ── Account deletion ─────────────────────────────────────────────────────────
/** Inside account deletion: end their schedules and clear the templates (they hold stop contacts). */
export async function endSchedulesFor(tx: Tx, userId: string) {
  await tx.update(errandSchedules).set({ status: 'ended', nextRunAt: null, template: {} }).where(eq(errandSchedules.customerId, userId));
}
