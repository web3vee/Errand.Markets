'use client';

import { useTranslations } from 'next-intl';
import { useActionState } from 'react';
import { Input } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { PlaceFormState } from './actions';

/** Save a recent place from a past errand under a name, in one step. */
export function RecentPlaceForm({ action, place, index }: { action: (s: PlaceFormState, f: FormData) => Promise<PlaceFormState>; place: string; index: number }) {
  const t = useTranslations('places');
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction)} className="flex flex-col gap-2">
      <input type="hidden" name="place" value={place} />
      <div className="flex gap-2">
        <label htmlFor={`recent-${index}`} className="sr-only">{t('label')}</label>
        <Input id={`recent-${index}`} name="label" required maxLength={40} placeholder={t('labelPlaceholder')} className="min-w-0 flex-1" />
        <Button type="submit" variant="secondary" disabled={pending}>{t('saveRecent')}</Button>
      </div>
      {state?.error ? <p role="alert" className="text-small text-danger">{state.error}</p> : null}
    </form>
  );
}
