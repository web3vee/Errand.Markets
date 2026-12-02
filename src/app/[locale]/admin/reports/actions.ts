'use server';

import { redirect } from 'next/navigation';
import { assignReport, reopenReport, ReportError, resolveReport, setAccountStatus } from '@/modules/messaging/reports';
import { defaultDb, requireAdmin } from '@/server/context';

const UUID = /^[0-9a-f-]{36}$/;
const back = (locale: string, id: string, q = '') => redirect(`/${locale}/admin/reports/${id}${q}`);

async function run(locale: string, reportId: string, fn: () => Promise<unknown>, ok: string) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof ReportError) back(locale, reportId, `?error=${e.code}`);
    throw e;
  }
  back(locale, reportId, `?done=${ok}`);
}

export async function resolveReportAction(locale: string, reportId: string, form: FormData) {
  const { account, scope } = await requireAdmin('support');
  const outcome = form.get('outcome') === 'dismissed' ? 'dismissed' : 'actioned';
  if (!UUID.test(reportId)) back(locale, reportId, '?error=not_found');
  await run(locale, reportId, () => resolveReport(defaultDb(), account.id, scope, reportId, outcome, String(form.get('note') ?? '')), outcome);
}

export async function reopenReportAction(locale: string, reportId: string) {
  const { account, scope } = await requireAdmin('support');
  await run(locale, reportId, () => reopenReport(defaultDb(), account.id, scope, reportId), 'reopened');
}

export async function assignReportAction(locale: string, reportId: string, toMe: boolean) {
  const { account, scope } = await requireAdmin('support');
  await run(locale, reportId, () => assignReport(defaultDb(), scope, reportId, toMe ? account.id : null), toMe ? 'assigned' : 'unassigned');
}

export async function accountStatusAction(locale: string, reportId: string, userId: string, status: 'suspended' | 'active', form: FormData) {
  const { account, scope } = await requireAdmin('support');
  if (!UUID.test(userId)) back(locale, reportId, '?error=not_found');
  await run(locale, reportId, () => setAccountStatus(defaultDb(), account.id, scope, userId, status, String(form.get('note') ?? '')), status);
}
