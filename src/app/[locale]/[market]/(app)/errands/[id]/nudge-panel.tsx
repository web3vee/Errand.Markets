import { getTranslations } from 'next-intl/server';
import { SubmitButton } from '@/ui/forms/submit-button';
import { raiseToSuggestedAction } from './actions';

type E = { id: string; status: string; version: number; priceMinor: bigint; priceNudgeMinor: bigint | null };

/**
 * Price guidance (docs/architecture/25): nobody has taken the errand yet and we suggested a price.
 * One tap raises it to that price (the amount is read from the errand on the server, not the form).
 */
export async function NudgePanel({ e, locale, slug, fmt }: { e: E; locale: string; slug: string; fmt: (m: bigint) => string }) {
  if (e.status !== 'open' || !e.priceNudgeMinor || e.priceNudgeMinor <= e.priceMinor) return null;
  const t = await getTranslations('pricing.guide');
  return (
    <section aria-labelledby="nudge-h" className="mt-6 rounded-lg border border-accent bg-accent-soft p-4 sm:p-5" data-testid="price-nudge">
      <h2 id="nudge-h" className="text-h3">{t('nudgeTitle')}</h2>
      <p className="mt-1 text-body text-ink-2">{t('nudgeBody', { amount: fmt(e.priceNudgeMinor) })}</p>
      <form action={raiseToSuggestedAction.bind(null, locale, slug, e.id)} className="mt-4 flex flex-wrap items-center gap-3">
        <input type="hidden" name="version" value={e.version} />
        <SubmitButton data-testid="price-nudge-raise">{t('raiseTo', { amount: fmt(e.priceNudgeMinor) })}</SubmitButton>
        <a href="#price-row" className="inline-flex min-h-11 items-center text-small underline">{t('chooseOwn')}</a>
      </form>
    </section>
  );
}
