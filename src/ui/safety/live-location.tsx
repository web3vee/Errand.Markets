'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

type Location = { lat: number; lng: number; accuracyM: number | null; recordedAt: string; stale: boolean; km: number | null; minutes: number | null; mapUrl: string };

/**
 * The customer's view of where their Runner is (docs/architecture/15). Asks every `intervalSeconds`
 * while the page is visible. The server only answers while the errand is in progress.
 */
export function LiveLocation({ errandId, runnerName, intervalSeconds }: { errandId: string; runnerName: string; intervalSeconds: number }) {
  const t = useTranslations('safety');
  const format = useFormatter();
  const [loc, setLoc] = useState<Location | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const r = await fetch(`/api/errands/${errandId}/location`, { cache: 'no-store' });
        if (!r.ok) return;
        const j = (await r.json()) as { location: Location | null };
        if (alive) setLoc(j.location);
      } catch { /* offline: keep what we have */ }
    };
    void load();
    const id = setInterval(load, intervalSeconds * 1000);
    document.addEventListener('visibilitychange', load);
    return () => { alive = false; clearInterval(id); document.removeEventListener('visibilitychange', load); };
  }, [errandId, intervalSeconds]);

  return (
    <section aria-labelledby="live-h" className="flex flex-col gap-2 rounded-md border border-line p-4" data-testid="live-location" aria-live="polite">
      <h3 id="live-h" className="text-h3">{t('liveTitle', { name: runnerName })}</h3>
      {loc === undefined ? <p className="text-small text-ink-3">{t('liveLoading')}</p> : loc === null ? (
        <p className="text-small text-ink-2" data-testid="live-none">{t('liveNone', { name: runnerName })}</p>
      ) : (
        <>
          {loc.km !== null && loc.minutes !== null ? (
            <p className="text-body font-medium" data-testid="live-eta">
              {t('liveEta', { distance: format.number(loc.km, { style: 'unit', unit: 'kilometer', maximumFractionDigits: 1 }), minutes: loc.minutes })}
            </p>
          ) : null}
          <p className={loc.stale ? 'text-small text-danger' : 'text-small text-ink-3'}>
            {t(loc.stale ? 'liveStale' : 'liveUpdated', { time: format.relativeTime(new Date(loc.recordedAt), new Date()) })}
          </p>
          <a href={loc.mapUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center self-start text-small underline">{t('liveMap')}</a>
        </>
      )}
    </section>
  );
}
