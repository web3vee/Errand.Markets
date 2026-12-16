import { getTranslations } from 'next-intl/server';
import type { profileCompleteness } from '@/modules/identity/domain/completeness';
import { IconCheck } from '@/ui/icons';

/** "Profile strength": a meter and a checklist; each open item links to where it's filled in. */
export async function CompletenessCard({ c }: { c: ReturnType<typeof profileCompleteness> }) {
  const t = await getTranslations('runnerOnboarding.completeness');
  return (
    <section aria-labelledby="strength-h" className="rounded-lg border border-line bg-surface p-5" data-testid="completeness">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="strength-h" className="text-h3">{t('title')}</h2>
        <span className="text-small tabular-nums text-ink-3">{t('progress', { done: c.done, total: c.total })}</span>
      </div>
      <div className="mt-3 h-2 rounded-full bg-sunken" role="meter" aria-labelledby="strength-h" aria-valuemin={0} aria-valuemax={c.total} aria-valuenow={c.done}
        aria-valuetext={t('progress', { done: c.done, total: c.total })}>
        <div className="h-2 rounded-full bg-accent transition-[width] duration-[var(--duration-base)]" style={{ width: `${c.percent}%` }} />
      </div>
      <p className="mt-3 text-small text-ink-2">{c.complete ? t('complete') : t('lead')}</p>
      <ul className="mt-4 flex flex-col">
        {c.items.map((i) => (
          <li key={i.key} className="border-t border-line first:border-t-0">
            {i.done ? (
              <span className="flex min-h-11 items-center gap-3 text-small text-ink-3">
                <span className="inline-flex size-5 items-center justify-center rounded-full bg-accent text-accent-ink"><IconCheck width={12} height={12} /></span>
                <span className="line-through decoration-line-strong">{t(`items.${i.key}`)}</span>
                <span className="sr-only">({t('doneLabel')})</span>
              </span>
            ) : (
              <a href={`#${i.key}`} className="flex min-h-11 items-center gap-3 rounded-md text-small font-medium text-ink hover:underline">
                <span className="inline-flex size-5 rounded-full border border-line-strong" aria-hidden />
                {t(`items.${i.key}`)}
                <span className="sr-only">({t('todoLabel')})</span>
              </a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
