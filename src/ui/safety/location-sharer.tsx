'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Notice } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';

type State = 'off' | 'starting' | 'on' | 'denied' | 'unsupported' | 'error' | 'ended';
type Fix = { lat: number; lng: number; accuracy: number };

/**
 * The Runner shares their live location with the customer while the errand is in progress
 * (docs/architecture/15). Sends the latest fix every `intervalSeconds` while this page is open; the
 * browser stops it when the app is closed, and the page says so. The choice is remembered per errand
 * so it carries on after a reload.
 */
export function LocationSharer({ errandId, customerName, intervalSeconds }: { errandId: string; customerName: string; intervalSeconds: number }) {
  const t = useTranslations('safety');
  const format = useFormatter();
  const [state, setState] = useState<State>('off');
  const [sentAt, setSentAt] = useState<Date | null>(null);
  const fix = useRef<Fix | null>(null);
  const watch = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const key = `errand-share:${errandId}`;

  const stop = useCallback((next: State, forget = true) => {
    if (watch.current !== null) navigator.geolocation.clearWatch(watch.current);
    if (timer.current) clearInterval(timer.current);
    watch.current = null; timer.current = null;
    if (forget) localStorage.removeItem(key);
    setState(next);
  }, [key]);

  const send = useCallback(async () => {
    const f = fix.current;
    if (!f) return;
    try {
      const r = await fetch(`/api/errands/${errandId}/location`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lat: f.lat, lng: f.lng, accuracy: f.accuracy }),
      });
      if (r.status === 409 || r.status === 404) { stop('ended'); return; }
      if (r.ok) setSentAt(new Date());
    } catch { /* offline: the next tick tries again */ }
  }, [errandId, stop]);

  const start = useCallback(() => {
    if (!('geolocation' in navigator)) { setState('unsupported'); return; }
    setState('starting');
    let first = true;
    watch.current = navigator.geolocation.watchPosition(
      (p) => {
        fix.current = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy };
        if (first) { first = false; setState('on'); localStorage.setItem(key, '1'); void send(); }
      },
      (err) => stop(err.code === err.PERMISSION_DENIED ? 'denied' : 'error', err.code === err.PERMISSION_DENIED),
      { enableHighAccuracy: true, maximumAge: 15_000, timeout: 30_000 },
    );
    timer.current = setInterval(() => void send(), intervalSeconds * 1000);
  }, [intervalSeconds, key, send, stop]);

  // Carry on after a reload if the Runner was sharing (the browser remembers the permission).
  useEffect(() => {
    if (localStorage.getItem(key) === '1') start();
    return () => {
      if (watch.current !== null) navigator.geolocation.clearWatch(watch.current);
      if (timer.current) clearInterval(timer.current);
    };
  }, [key, start]);

  const on = state === 'on' || state === 'starting';
  return (
    <section aria-labelledby="share-h" className="flex flex-col gap-3 rounded-md border border-line p-4" data-testid="location-sharer" data-state={state}>
      <h3 id="share-h" className="text-h3">{t('shareTitle')}</h3>
      <p className="text-small text-ink-2">{t('shareLead', { name: customerName })}</p>
      {state === 'on' ? (
        <p className="text-small font-medium" role="status">
          {sentAt ? t('sharingSince', { time: format.dateTime(sentAt, { timeStyle: 'short' }) }) : t('sharing')}
        </p>
      ) : null}
      {state === 'denied' ? <Notice tone="danger">{t('shareDenied')}</Notice> : null}
      {state === 'unsupported' ? <Notice tone="danger">{t('shareUnsupported')}</Notice> : null}
      {state === 'error' ? <Notice tone="danger">{t('shareError')}</Notice> : null}
      {state === 'ended' ? <Notice>{t('shareEnded')}</Notice> : null}
      {state !== 'ended' ? (
        on ? (
          <Button type="button" variant="secondary" className="self-start" onClick={() => stop('off')} data-testid="share-stop">{t('shareStop')}</Button>
        ) : (
          <Button type="button" className="self-start" onClick={start} data-testid="share-start">{t('shareStart')}</Button>
        )
      ) : null}
      <p className="text-small text-ink-3">{t('shareKeepOpen')}</p>
    </section>
  );
}
