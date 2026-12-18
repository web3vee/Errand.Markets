'use client';

import { useTranslations } from 'next-intl';
import { useActionState, useState } from 'react';
import { Field, Input, Notice } from '@/ui/forms/fields';
import { emptyLocation, LocationFields, type AreaOption, type LocationValue } from '@/ui/forms/location-fields';
import { Button } from '@/ui/primitives/button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { PlaceFormState } from './actions';

/** Add or change a saved place (31): a name, then the same area, pin, landmark and contact as a stop. */
export function PlaceForm({ action, areas, initial }: {
  action: (s: PlaceFormState, f: FormData) => Promise<PlaceFormState>; areas: AreaOption[];
  initial?: { label: string; value: LocationValue } | null;
}) {
  const t = useTranslations('places');
  const [state, formAction, pending] = useActionState(action, null);
  const [label, setLabel] = useState(initial?.label ?? '');
  const [value, setValue] = useState<LocationValue>(initial?.value ?? emptyLocation());
  return (
    <form action={formAction} className="mt-8 flex flex-col gap-6"
      onSubmit={submitWithoutReset(formAction, (form) => {
        (form.elements.namedItem('payload') as HTMLInputElement).value = JSON.stringify({ label, serviceAreaId: value.serviceAreaId, lat: value.lat, lng: value.lng,
          pinSource: value.pinSource, landmark: value.landmark, contactName: value.contactName, contactPhone: value.contactPhone });
      })}>
      <input type="hidden" name="payload" />
      {state?.error ? <Notice tone="danger">{state.error}</Notice> : null}
      <Field id="place-label" label={t('label')} hint={t('labelHint')}>
        <Input id="place-label" value={label} onChange={(e) => setLabel(e.target.value)} required maxLength={40} aria-describedby="place-label-hint" />
      </Field>
      <LocationFields id="place" value={value} onChange={setValue} areas={areas} />
      <div><Button type="submit" disabled={pending}>{pending ? t('saving') : t('save')}</Button></div>
    </form>
  );
}
