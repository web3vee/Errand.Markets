/**
 * Health alerts to ops (docs/architecture/16, Q33). Once a day per market, from ALERT_HOUR market time,
 * the sweep looks at the last 7 full days and tells the market's ops admins if the fill rate is low or
 * falling, areas are short of Runners, or Runners keep backing out after payment. Each day is checked
 * once (ops_health_checks), whether or not it found anything.
 */
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { asSystem, type Db } from '../../../db/client';
import { adminGrants, markets, opsHealthChecks, serviceAreas, userRoles, users } from '../../../db/schema';
import { ALERT_DAYS, ALERT_HOUR, fullDaysWindow, healthAlerts, localDate, type HealthAlert } from './domain/health';
import { marketHealth } from './service';

export type DueAlert = { marketId: string; day: string; alerts: HealthAlert[]; areaNames: Map<string, Record<string, string>>; opsIds: string[] };

const localHour = (now: Date, timeZone: string) => Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone }).format(now));

/** Run today's check for each live market that hasn't had it. Returns only checks that found something. */
export async function healthAlertsDue(db: Db, now = new Date(), only?: string[]): Promise<DueAlert[]> {
  const list = await asSystem(db, 'insights.alerts markets', (tx) => tx.select({ id: markets.id, timezone: markets.timezone }).from(markets)
    .where(only ? inArray(markets.id, only) : eq(markets.status, 'active')));
  const out: DueAlert[] = [];
  for (const m of list) {
    if (localHour(now, m.timezone) < ALERT_HOUR) continue;
    const day = localDate(now, m.timezone);
    const [done] = await asSystem(db, 'insights.alerts done?', (tx) => tx.select({ day: opsHealthChecks.day }).from(opsHealthChecks)
      .where(and(eq(opsHealthChecks.marketId, m.id), eq(opsHealthChecks.day, day))));
    if (done) continue;
    const h = await marketHealth(db, { marketId: m.id, timezone: m.timezone, scope: 'all', window: fullDaysWindow(now, ALERT_DAYS, m.timezone) });
    const alerts = healthAlerts(h);
    // Claim the day first: if two sweeps race, only one inserts and tells ops.
    const claimed = await asSystem(db, 'insights.alerts record', (tx) => tx.insert(opsHealthChecks).values({ marketId: m.id, day, alerts, createdAt: now })
      .onConflictDoNothing().returning({ day: opsHealthChecks.day }));
    if (!claimed.length || alerts.length === 0) continue;
    const areaIds = alerts.flatMap((a) => (a.kind === 'areas' ? a.areaIds : []));
    const areas = areaIds.length ? await asSystem(db, 'insights.alerts areas', (tx) => tx.select({ id: serviceAreas.id, name: serviceAreas.name }).from(serviceAreas).where(inArray(serviceAreas.id, areaIds))) : [];
    out.push({ marketId: m.id, day, alerts, areaNames: new Map(areas.map((a) => [a.id, a.name as Record<string, string>])), opsIds: await opsStaffFor(db, m.id) });
  }
  return out;
}

/** Admins with ops (or super) for a market: who hears about its health. */
export async function opsStaffFor(db: Db, marketId: string) {
  const rows = await asSystem(db, 'insights.ops staff list (notifications)', (tx) => tx.selectDistinct({ id: adminGrants.userId }).from(adminGrants)
    .innerJoin(userRoles, and(eq(userRoles.userId, adminGrants.userId), eq(userRoles.role, 'admin'), eq(userRoles.status, 'active')))
    .innerJoin(users, and(eq(users.id, adminGrants.userId), eq(users.status, 'active')))
    .where(and(isNull(adminGrants.revokedAt), or(isNull(adminGrants.marketId), eq(adminGrants.marketId, marketId)),
      sql`('ops' = any(${adminGrants.permissions}) or 'super' = any(${adminGrants.permissions}))`)));
  return rows.map((r) => r.id);
}
