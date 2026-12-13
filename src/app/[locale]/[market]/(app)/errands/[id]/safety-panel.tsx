import { getTranslations } from 'next-intl/server';
import type { errands, safetyAlerts } from '../../../../../../../db/schema';
import { SHARE_INTERVAL_SECONDS, SOS_STATUSES } from '@/modules/safety/domain/safety';
import { Notice } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { LiveLocation } from '@/ui/safety/live-location';
import { LocationSharer } from '@/ui/safety/location-sharer';
import { SosForm } from '@/ui/safety/sos-form';
import { checkInOkAction, sosAction } from './safety-actions';

type Errand = typeof errands.$inferSelect;
type Alert = typeof safetyAlerts.$inferSelect;

/**
 * "Are you OK?" for the Runner when an errand runs long. Shown at the top of the errand page, above
 * everything else, so it can't be missed: an unanswered one becomes an alert for the safety team.
 */
export async function CheckInPrompt({ e, role, locale, slug }: { e: Errand; role: 'customer' | 'runner' | null; locale: string; slug: string }) {
  if (role !== 'runner' || e.status !== 'in_progress' || !e.checkInPromptedAt) return null;
  const t = await getTranslations('safety');
  return (
    <section aria-labelledby="check-in-h" className="flex flex-col gap-3 rounded-md border border-accent bg-accent-soft p-4" data-testid="check-in">
      <p id="check-in-h" className="font-medium">{t('checkInAsk')}</p>
      <p className="text-small text-ink-2">{t('checkInLead')}</p>
      <form action={checkInOkAction.bind(null, locale, slug, e.id)}><SubmitButton data-testid="check-in-ok">{t('checkInOk')}</SubmitButton></form>
    </section>
  );
}

/**
 * Safety on the errand page (docs/architecture/15), once the errand is paid for and until it's done:
 * live location (Runner shares, customer sees), the handover code, and "Get help" with the
 * market's emergency numbers. Nothing here tells one side about the other's alert.
 */
export async function SafetyPanel({ e, role, locale, slug, otherName, emergencyNumbers, handover, myAlert }: {
  e: Errand; role: 'customer' | 'runner'; locale: string; slug: string; otherName: string; emergencyNumbers: string[];
  /** Customer only: the code to read out at the door. */ handover: { code: string; verifiedAt: Date | null } | null;
  myAlert: Alert | null;
}) {
  if (!SOS_STATUSES.includes(e.status)) return null;
  const t = await getTranslations('safety');
  const isCustomer = role === 'customer';
  const inProgress = e.status === 'in_progress';
  const numbers = emergencyNumbers.map((n, i) => (
    <span key={n}>{i ? ' · ' : ''}<a href={`tel:${n}`} dir="ltr" className="font-medium underline">{n}</a></span>
  ));

  return (
    <section aria-labelledby="safety-h" className="mt-6 flex flex-col gap-4" data-testid="safety-panel">
      <h2 id="safety-h" className="sr-only">{t('title')}</h2>

      {isCustomer && handover && !handover.verifiedAt && (e.status === 'funded' || inProgress) ? (
        <section className="flex flex-col gap-1 rounded-md border border-line p-4" data-testid="handover-code">
          <p className="text-small text-ink-3">{t('handoverTitle')}</p>
          <p className="text-h2 tabular-nums tracking-[0.3em]" dir="ltr">{handover.code}</p>
          <p className="text-small text-ink-2">{t('handoverLead', { name: otherName })}</p>
        </section>
      ) : null}

      {inProgress ? (isCustomer
        ? <LiveLocation errandId={e.id} runnerName={otherName} intervalSeconds={SHARE_INTERVAL_SECONDS} />
        : <LocationSharer errandId={e.id} customerName={otherName} intervalSeconds={SHARE_INTERVAL_SECONDS} />) : null}

      {myAlert ? (
        <Notice tone="danger" title={myAlert.status === 'acknowledged' ? t('alertAcknowledged') : t('alertOpen')}>
          <span data-testid="my-alert" data-status={myAlert.status}>{t('alertCall')} {numbers}</span>
        </Notice>
      ) : (
        <div className="flex flex-col gap-2">
          <SosForm action={sosAction.bind(null, locale, slug, e.id)} />
          <p className="text-small text-ink-3" data-testid="emergency-numbers">{t('emergencyLine')} {numbers}</p>
        </div>
      )}
    </section>
  );
}
