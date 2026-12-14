import Link from 'next/link';
import { getFormatter, getTranslations } from 'next-intl/server';
import { reservationActive, SAVEABLE_STATUSES } from '@/modules/rehire/domain/rehire';
import { Button } from '@/ui/primitives/button';
import { openToEveryoneAction, saveRunnerAction } from './rehire-actions';

type E = { id: string; status: string; runnerId: string | null; reservedFor: string | null; reservedUntil: Date | null; reservationEndedAt: Date | null };

/**
 * Rehire on the customer's errand page (docs/architecture/17): while the errand is held for a saved
 * Runner, who and until when (and "open to everyone now"); once it's done, save the Runner.
 */
export async function RehirePanel({ e, locale, slug, timeZone, names, saved }: {
  e: E; locale: string; slug: string; timeZone: string; names: Map<string, string>; saved: boolean;
}) {
  const t = await getTranslations('rehire');
  const format = await getFormatter();
  const now = new Date();
  if (reservationActive(e, now) && e.reservedFor) {
    return (
      <section className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="rehire-held" aria-labelledby="rehire-held-h">
        <h2 id="rehire-held-h" className="text-h3">{t('heldTitle', { name: names.get(e.reservedFor) ?? '' })}</h2>
        <p className="mt-1 text-small text-ink-2">{t('heldBody', { time: format.dateTime(e.reservedUntil!, { timeStyle: 'short', timeZone }) })}</p>
        <form action={openToEveryoneAction.bind(null, locale, slug, e.id)} className="mt-3">
          <Button type="submit" variant="secondary">{t('openNow')}</Button>
        </form>
      </section>
    );
  }
  if (e.runnerId && (SAVEABLE_STATUSES as readonly string[]).includes(e.status)) {
    const name = names.get(e.runnerId) ?? '';
    return (
      <section className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="rehire-save" aria-labelledby="rehire-save-h">
        <h2 id="rehire-save-h" className="text-h3">{saved ? t('savedTitle', { name }) : t('saveTitle', { name })}</h2>
        <p className="mt-1 text-small text-ink-2">{saved ? t('savedBody') : t('saveBody', { name })}</p>
        <div className="mt-3 flex flex-wrap gap-3">
          {saved ? (
            <>
              <Button asChild><Link href={`/${locale}/${slug}/errands/new?for=${e.runnerId}`}>{t('postFor', { name })}</Link></Button>
              <Button asChild variant="secondary"><Link href={`/${locale}/${slug}/account/runners`}>{t('yourRunners')}</Link></Button>
            </>
          ) : (
            <form action={saveRunnerAction.bind(null, locale, slug, e.id)}><Button type="submit">{t('save', { name })}</Button></form>
          )}
        </div>
      </section>
    );
  }
  return null;
}
