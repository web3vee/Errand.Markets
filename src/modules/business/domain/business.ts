/**
 * Business accounts (docs/architecture/18), the pure half: roles, limits, the month a statement covers,
 * budget arithmetic and CSV. No database here.
 */
import { localDate, localMidnight } from '../../insights/domain/health';

export const BUSINESS_ROLES = ['admin', 'poster', 'viewer'] as const;
export type BusinessRole = (typeof BUSINESS_ROLES)[number];

/** Members per business, and active businesses per person (also enforced in the database). */
export const MAX_MEMBERS = 50;
export const MAX_BUSINESSES_PER_PERSON = 10;
/** How long an invitation stays open. */
export const INVITE_DAYS = 7;
export const NAME_MIN = 2;
export const NAME_MAX = 80;

/**
 * Errand statuses that count against the monthly budget: live or done. Drafts, cancelled, expired and
 * refunded errands don't (the database trigger uses the same list).
 */
export const BUDGET_STATUSES = ['open', 'offer_accepted', 'funded', 'in_progress', 'completed_pending_confirmation', 'confirmed', 'paid_out', 'disputed'] as const;

export function isRole(v: unknown): v is BusinessRole {
  return typeof v === 'string' && (BUSINESS_ROLES as readonly string[]).includes(v);
}
/** Admins and posters may post errands for the business. */
export function canPost(role: BusinessRole | null | undefined): boolean {
  return role === 'admin' || role === 'poster';
}
/** Only admins manage the team, invitations, limits and closing. */
export function canManage(role: BusinessRole | null | undefined): boolean {
  return role === 'admin';
}

/** Trimmed, inner whitespace collapsed; null when too short or long. */
export function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s.length >= NAME_MIN && s.length <= NAME_MAX ? s : null;
}

/** What an errand is worth for the cap and the budget: its price plus estimated items (fees excluded). */
export function errandValue(priceMinor: bigint, itemEstimateMinor: bigint): bigint {
  return priceMinor + itemEstimateMinor;
}

export type Limits = { monthlyBudgetMinor: bigint | null; errandCapMinor: bigint | null };
export type LimitCheck = { ok: true } | { ok: false; reason: 'over_cap' | 'over_budget' };

/** Would an errand of this value fit the business's cap and what's left of this month's budget? */
export function checkLimits(limits: Limits, spentThisMonthMinor: bigint, valueMinor: bigint): LimitCheck {
  if (limits.errandCapMinor !== null && valueMinor > limits.errandCapMinor) return { ok: false, reason: 'over_cap' };
  if (limits.monthlyBudgetMinor !== null && spentThisMonthMinor + valueMinor > limits.monthlyBudgetMinor) return { ok: false, reason: 'over_budget' };
  return { ok: true };
}

/** Budget left this month (never below 0), or null when there's no budget. */
export function budgetLeft(limits: Limits, spentMinor: bigint): bigint | null {
  if (limits.monthlyBudgetMinor === null) return null;
  const left = limits.monthlyBudgetMinor - spentMinor;
  return left > 0n ? left : 0n;
}

/** Share of the budget used, 0–1 (capped), or null when there's no budget. */
export function budgetUsed(limits: Limits, spentMinor: bigint): number | null {
  if (limits.monthlyBudgetMinor === null) return null;
  return Math.min(1, Number(spentMinor) / Number(limits.monthlyBudgetMinor));
}

// ── Months (market time) ─────────────────────────────────────────────────────
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The local month (YYYY-MM) an instant falls in. */
export function localMonth(d: Date, timeZone: string): string {
  return localDate(d, timeZone).slice(0, 7);
}

/** A YYYY-MM from a query string, if valid and not in the future; else the current month. */
export function parseMonth(v: unknown, now: Date, timeZone: string): string {
  const current = localMonth(now, timeZone);
  if (typeof v !== 'string' || !MONTH.test(v)) return current;
  return v > current ? current : v;
}

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const i = y * 12 + (m - 1) + by;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
}

/** The instants a local month runs between: [from, to). DST-safe. */
export function monthWindow(month: string, timeZone: string): { from: Date; to: Date } {
  return { from: localMidnight(`${month}-01`, timeZone), to: localMidnight(`${shiftMonth(month, 1)}-01`, timeZone) };
}

// ── CSV ──────────────────────────────────────────────────────────────────────
/**
 * One CSV cell. Quoted when needed; a leading = + - @ (or tab/CR) gets a ' in front so a spreadsheet
 * never runs it as a formula (errand titles are typed by people).
 */
export function csvCell(v: string | number | bigint | null | undefined): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows to CSV text (CRLF line ends, as RFC 4180 has it). A BOM helps spreadsheets read UTF-8. */
export function toCsv(rows: (string | number | bigint | null | undefined)[][]): string {
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Admins are warned once a month when the team's errands reach this share of its budget. */
export const BUDGET_WARN_PERCENT = 80n;
export function budgetNearlyUsed(monthlyBudgetMinor: bigint | null, spentMinor: bigint): boolean {
  return monthlyBudgetMinor !== null && monthlyBudgetMinor > 0n && spentMinor * 100n >= monthlyBudgetMinor * BUDGET_WARN_PERCENT;
}
