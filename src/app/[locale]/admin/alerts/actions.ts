'use server';

import { redirect } from 'next/navigation';
import { KINDS } from '@/modules/alerts/domain/alerts';
import { acknowledgeAlert, AlertError, saveAlertSettings, saveSubscriptions, snoozeAlert, type StaffScopes } from '@/modules/alerts/service';
import { adminScope } from '@/modules/identity/domain/policy';
import { defaultDb, requireAdminAnyOf } from '@/server/context';

const PERMS = ['ops', 'support', 'finance', 'config'] as const;

async function staff() {
  const { account } = await requireAdminAnyOf([...PERMS]);
  const scopes = Object.fromEntries(PERMS.map((p) => [p, adminScope(account.roles, account.adminGrants, p)])) as StaffScopes;
  return { account, scopes };
}
const back = (locale: string, market: string, q: string) => `/${locale}/admin/alerts?${new URLSearchParams({ ...(market ? { market } : {}), ok: q }).toString()}`;

async function attempt(fn: () => Promise<unknown>) {
  try { await fn(); return null; } catch (e) {
    if (e instanceof AlertError) return e.code;
    throw e;
  }
}

export async function acknowledgeAction(locale: string, market: string, alertId: string) {
  const { account, scopes } = await staff();
  const err = await attempt(() => acknowledgeAlert(defaultDb(), { adminId: account.id, scopes, alertId }));
  redirect(back(locale, market, err ? `error_${err}` : 'acknowledged'));
}

export async function snoozeAction(locale: string, market: string, alertId: string, form: FormData) {
  const { account, scopes } = await staff();
  const err = await attempt(() => snoozeAlert(defaultDb(), { adminId: account.id, scopes, alertId, hours: Number(form.get('hours')) }));
  redirect(back(locale, market, err ? `error_${err}` : 'snoozed'));
}

export async function saveSettingsAction(locale: string, market: string, marketId: string, kind: string, form: FormData) {
  const { account, scopes } = await staff();
  const err = await attempt(() => saveAlertSettings(defaultDb(), { adminId: account.id, scopes, marketId, kind,
    settings: { enabled: form.get('enabled') === 'on', minutes: Number(form.get('minutes') ?? 0), minCount: Number(form.get('minCount')) } }));
  redirect(back(locale, market, err ? `error_${err}` : 'settings'));
}

export async function saveSubscriptionsAction(locale: string, market: string, form: FormData) {
  const { account } = await staff();
  const shown = String(form.get('kinds') ?? '').split(',');
  const choices = Object.fromEntries(KINDS.filter((k) => shown.includes(k)).map((k) => [k, {
    push: form.get(`${k}:push`) === 'on', sms: form.get(`${k}:sms`) === 'on', email: form.get(`${k}:email`) === 'on',
  }]));
  await saveSubscriptions(defaultDb(), account.id, choices);
  redirect(back(locale, market, 'subscriptions'));
}
