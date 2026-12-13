'use client';

import { useTranslations } from 'next-intl';
import { startTransition, useActionState, useRef } from 'react';
import { Notice, Textarea } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';

export type SosState = { error?: string } | null;

/** Ask the device where we are, but never hold up a call for help for long. */
function position(timeoutMs: number): Promise<GeolocationPosition | null> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = setTimeout(() => resolve(null), timeoutMs);
    navigator.geolocation.getCurrentPosition(
      (p) => { clearTimeout(done); resolve(p); },
      () => { clearTimeout(done); resolve(null); },
      { enableHighAccuracy: true, maximumAge: 60_000, timeout: timeoutMs },
    );
  });
}

/**
 * "Get help" (docs/architecture/15). One confirm step so it isn't pressed by accident, then it sends
 * straight away with the device's position if it can get one within a few seconds.
 */
export function SosForm({ action }: { action: (s: SosState, f: FormData) => Promise<SosState> }) {
  const t = useTranslations('safety');
  const [state, act, pending] = useActionState(action, null);
  const form = useRef<HTMLFormElement>(null);

  async function confirm() {
    if (!form.current) return;
    const fd = new FormData(form.current);
    const p = await position(4000);
    if (p) { fd.set('lat', String(p.coords.latitude)); fd.set('lng', String(p.coords.longitude)); fd.set('accuracy', String(p.coords.accuracy)); }
    startTransition(() => act(fd));
  }

  return (
    <details className="rounded-md border border-danger p-4" data-testid="sos">
      <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium text-danger">{t('sosOpen')}</summary>
      <form ref={form} className="mt-3 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void confirm(); }}>
        <p className="text-small text-ink-2">{t('sosLead')}</p>
        <label className="flex flex-col gap-1.5 text-small font-medium">{t('sosNote')}<Textarea name="note" maxLength={500} rows={2} /></label>
        {state?.error ? <Notice tone="danger">{state.error}</Notice> : null}
        <Button type="submit" variant="ink" size="lg" className="self-start" disabled={pending} aria-disabled={pending} data-testid="sos-confirm">
          {pending ? t('sosSending') : t('sosConfirm')}
        </Button>
      </form>
    </details>
  );
}
