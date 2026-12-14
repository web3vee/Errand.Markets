import { describe, expect, it } from 'vitest';
import {
  budgetLeft, budgetUsed, canManage, canPost, checkLimits, cleanName, csvCell, errandValue, isRole, localMonth, monthWindow, parseMonth, shiftMonth, toCsv,
} from '@/modules/business/domain/business';

describe('roles', () => {
  it('admins manage; admins and posters post; viewers only look', () => {
    expect([canPost('admin'), canPost('poster'), canPost('viewer'), canPost(null)]).toEqual([true, true, false, false]);
    expect([canManage('admin'), canManage('poster'), canManage('viewer')]).toEqual([true, false, false]);
    expect([isRole('poster'), isRole('owner'), isRole(3)]).toEqual([true, false, false]);
  });
  it('cleans names and rejects too short or long ones', () => {
    expect(cleanName('  Kola \n  Foods ')).toBe('Kola Foods');
    expect(cleanName(' x ')).toBeNull();
    expect(cleanName('a'.repeat(81))).toBeNull();
    expect(cleanName(null)).toBeNull();
  });
});

describe('limits', () => {
  const limits = { monthlyBudgetMinor: 300_000n, errandCapMinor: 150_000n };
  it('values an errand as price plus estimated items', () => {
    expect(errandValue(100_000n, 50_000n)).toBe(150_000n);
  });
  it('allows up to the cap and the budget exactly, not past them', () => {
    expect(checkLimits(limits, 0n, 150_000n)).toEqual({ ok: true });
    expect(checkLimits(limits, 0n, 150_001n)).toEqual({ ok: false, reason: 'over_cap' });
    expect(checkLimits(limits, 150_000n, 150_000n)).toEqual({ ok: true });
    expect(checkLimits(limits, 150_001n, 150_000n)).toEqual({ ok: false, reason: 'over_budget' });
    expect(checkLimits({ monthlyBudgetMinor: null, errandCapMinor: null }, 10n ** 12n, 10n ** 12n)).toEqual({ ok: true });
  });
  it('reports what is left and used, never below zero or above all', () => {
    expect(budgetLeft(limits, 100_000n)).toBe(200_000n);
    expect(budgetLeft(limits, 400_000n)).toBe(0n);
    expect(budgetLeft({ monthlyBudgetMinor: null, errandCapMinor: null }, 1n)).toBeNull();
    expect(budgetUsed(limits, 75_000n)).toBe(0.25);
    expect(budgetUsed(limits, 900_000n)).toBe(1);
  });
});

describe('months (market time)', () => {
  it('takes the local month, not the UTC one', () => {
    // 23:30 UTC on 31 Jan is already February in Lagos (UTC+1), still January in St Vincent (UTC−4).
    const t = new Date('2026-01-31T23:30:00Z');
    expect(localMonth(t, 'Africa/Lagos')).toBe('2026-02');
    expect(localMonth(t, 'America/St_Vincent')).toBe('2026-01');
  });
  it('parses a month from a query string, defaulting to now and refusing the future', () => {
    const now = new Date('2026-12-14T10:00:00Z');
    expect(parseMonth('2026-03', now, 'UTC')).toBe('2026-03');
    expect(parseMonth('2027-01', now, 'UTC')).toBe('2026-12');
    for (const bad of ['2026-13', '26-01', '2026-1', undefined, ['2026-01']]) expect(parseMonth(bad, now, 'UTC')).toBe('2026-12');
  });
  it('shifts across years', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2026-05', 0)).toBe('2026-05');
  });
  it('gives the instants a month runs between, DST included', () => {
    expect(monthWindow('2026-02', 'Africa/Lagos')).toEqual({ from: new Date('2026-01-31T23:00:00Z'), to: new Date('2026-02-28T23:00:00Z') });
    // London changes clocks in March: midnight 1 April is 23:00 UTC on 31 March.
    expect(monthWindow('2026-03', 'Europe/London')).toEqual({ from: new Date('2026-03-01T00:00:00Z'), to: new Date('2026-03-31T23:00:00Z') });
  });
});

describe('CSV', () => {
  it('quotes when needed and neutralises formulas typed into titles', () => {
    expect(csvCell('Office run')).toBe('Office run');
    expect(csvCell('Paper, pens')).toBe('"Paper, pens"');
    expect(csvCell('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1 234')).toBe("'+1 234");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('-5')).toBe("'-5");
    expect(csvCell(-5n)).toBe('-5'); // numbers we write ourselves stay numbers
    expect(csvCell(null)).toBe('');
  });
  it('writes a BOM and CRLF lines', () => {
    expect(toCsv([['a', 'b'], ['1', null]])).toBe('﻿a,b\r\n1,\r\n');
  });
});
