import 'server-only';
import { parseMarketPhone } from '@/lib/phone';
import { smsFor, providerContext } from '@/providers/registry';
import { mapLink } from '@/modules/safety/domain/safety';
import { markContactNotified, raiseSos, safetyStaffFor, type checkInsDue } from '@/modules/safety/service';
import { notify, type NotificationType } from '@/modules/notifications/service';
import { defaultDb, getMarketById, providerDeps } from './context';
import { enqueue } from './jobs';
import { renderMessage } from './render-notification';
import { reportError } from './observability';

/**
 * Side effects of safety events (docs/architecture/15). Staff hear about every alert by push and SMS.
 * The other party to the errand is never told.
 */
async function send(userIds: string[], marketId: string, type: NotificationType, payload: Record<string, unknown>) {
  const ids = await notify(defaultDb(), { userIds, marketId, type, payload });
  for (const id of ids) await enqueue('notifications/deliver', { deliveryId: id });
}
const adminUrl = (alertId: string) => `/en/admin/safety/${alertId}`;

async function alertStaff(a: { alertId: string; marketId: string; title: string }, kind: 'sos_customer' | 'sos_runner' | 'missed_check_in') {
  const staff = await safetyStaffFor(defaultDb(), a.marketId);
  await send(staff, a.marketId, 'safety_alert', { title: a.title, kind, alertId: a.alertId, url: adminUrl(a.alertId) });
}

/** "Get help" pressed: alert staff and, for a Runner, text their emergency contact. */
export async function raiseSosAndAlert(userId: string, errandId: string, input: Parameters<typeof raiseSos>[3]) {
  const r = await raiseSos(defaultDb(), userId, errandId, input);
  if (r.existing) return r;
  await alertStaff(r, r.raisedRole === 'runner' ? 'sos_runner' : 'sos_customer');
  if (r.contact) {
    const m = await getMarketById(r.marketId);
    if (m) {
      const lang = m.uiLanguages[0] ?? 'en';
      const body = renderMessage(lang, r.point ? 'safety.contactSmsWithPlace' : 'safety.contactSms', {
        runner: r.contact.runnerName ?? '', contact: r.contact.name ?? '', link: r.point ? mapLink(r.point) : '',
      });
      try {
        await smsFor(m, providerDeps(m, lang)).send(providerContext(m, lang), { toE164: r.contact.phone, body, purpose: 'transactional' });
        await markContactNotified(defaultDb(), r.alertId);
      } catch (e) {
        // Staff still have the alert (and the contact's number on it); don't fail the button press.
        reportError('safety.contact_sms_failed', e, { market: m.code, alertId: r.alertId });
      }
    }
  }
  return r;
}

/** The sweep's check-in results: ask Runners, alert staff about unanswered ones. */
export async function onCheckIns(r: Awaited<ReturnType<typeof checkInsDue>>) {
  for (const p of r.prompts) {
    const m = await getMarketById(p.marketId);
    await send([p.runnerId], p.marketId, 'safety_check_in', { title: p.title, errandId: p.errandId, url: `/en/${m?.slug ?? ''}/errands/${p.errandId}` });
  }
  for (const a of r.alerts) await alertStaff(a, 'missed_check_in');
}

/** Staff picked up or closed an alert: tell whoever asked for help (system alerts have nobody to tell). */
export async function onAlertHandled(step: 'acknowledged' | 'resolved', a: { marketId: string; errandId: string; raisedBy: string | null; title: string }) {
  if (!a.raisedBy) return;
  const m = await getMarketById(a.marketId);
  await send([a.raisedBy], a.marketId, step === 'acknowledged' ? 'safety_acknowledged' : 'safety_resolved', {
    title: a.title, errandId: a.errandId, url: `/en/${m?.slug ?? ''}/errands/${a.errandId}`,
  });
}

/** A phone number for staff to read and dial. */
export function dialable(e164: string | null, regions: string[]) {
  if (!e164) return null;
  const p = parseMarketPhone(e164, regions);
  return { e164, label: p.ok ? (p.country === regions[0] ? p.national : p.international) : e164 };
}
