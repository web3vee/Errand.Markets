'use client';

import { useTranslations } from 'next-intl';
import { useActionState } from 'react';
import { describedBy, Field, Input } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { FormState } from '../sign-in/actions';

/** `compact`: one line (field + button), label for screen readers only — for a settings row that already names it. */
export function NameForm({ action, next, initial, submitLabel, compact = false }: { action: (s: FormState, f: FormData) => Promise<FormState>; next?: string | null; initial?: string | null; submitLabel?: string; compact?: boolean }) {
  const t = useTranslations('onboarding');
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction)} className={compact ? 'flex flex-col gap-3 sm:flex-row sm:items-start' : 'mt-8 flex flex-col gap-5'} noValidate>
      {next ? <input type="hidden" name="next" value={next} /> : null}
      <Field id="name" label={t('nameLabel')} error={state?.error} className={compact ? 'min-w-0 flex-1' : undefined} labelClassName={compact ? 'sr-only' : undefined}>
        <Input id="name" name="name" autoComplete="name" required minLength={2} maxLength={60} defaultValue={state?.values?.name ?? initial ?? ''}
          aria-invalid={Boolean(state?.error)} aria-describedby={describedBy('name', false, state?.error)} />
      </Field>
      <SubmitButton size={compact ? 'md' : 'lg'} variant={compact ? 'secondary' : undefined} disabled={pending}>{submitLabel ?? t('continue')}</SubmitButton>
    </form>
  );
}
