'use client';

import { useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { deserializeGuideData, pickGuide, pricePosition, type DistanceBand, type SerializedGuideData } from '@/modules/pricing/domain/guide';

/**
 * Price guidance (docs/architecture/29) in the post form: the range errands like this usually pay,
 * a one-tap "Use" for the typical price, and a plain warning (never a block) when the price is below it.
 */
export function PriceGuide({ data, categoryKey, areaId, band, priceMinor, fmt, onUse }: {
  data: SerializedGuideData | null; categoryKey: string; areaId: string | null; band: DistanceBand; priceMinor: bigint;
  fmt: (minor: bigint) => string; onUse: (minor: bigint) => void;
}) {
  const t = useTranslations('pricing.guide');
  const parsed = useMemo(() => (data ? deserializeGuideData(data) : null), [data]);
  if (!parsed || !categoryKey) return null;
  const g = pickGuide(parsed.stats, parsed.starting, { categoryKey, areaId, band }, parsed.minorUnit);
  if (!g) return null;
  const pos = priceMinor > 0n ? pricePosition(priceMinor, g) : null;
  return (
    <section aria-labelledby="price-guide-h" className="rounded-md border border-line bg-surface p-4" data-testid="price-guide" data-source={g.source} data-position={pos ?? ''}>
      <h3 id="price-guide-h" className="text-small font-medium text-ink-3">{t('title')}</h3>
      <p className="mt-1 text-body text-ink">
        {t('range', { low: fmt(g.lowMinor), high: fmt(g.highMinor) })}
      </p>
      <p className="mt-1 text-small text-ink-3">{g.source === 'starting' ? t('fromStarting') : t('fromErrands', { count: g.samples, where: g.source })}</p>
      <div aria-live="polite">
        {pos === 'below' ? <p className="mt-3 text-small font-medium text-ink" data-testid="price-guide-low">{t('below', { low: fmt(g.lowMinor) })}</p> : null}
        {pos === 'within' ? <p className="mt-3 text-small text-ink-2">{t('within')}</p> : null}
        {pos === 'above' ? <p className="mt-3 text-small text-ink-2">{t('above')}</p> : null}
      </div>
      {priceMinor !== g.typicalMinor ? (
        <button type="button" onClick={() => onUse(g.typicalMinor)} data-testid="price-guide-use"
          className="mt-3 inline-flex min-h-11 items-center rounded-md border border-line-strong px-4 text-small font-medium hover:bg-sunken">
          {t('use', { amount: fmt(g.typicalMinor) })}
        </button>
      ) : null}
    </section>
  );
}
