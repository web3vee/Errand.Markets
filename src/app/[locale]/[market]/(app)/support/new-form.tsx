'use client';

import { useTranslations } from 'next-intl';
import { useActionState } from 'react';
import { MESSAGE_MAX } from '@/modules/messaging/domain/limits';
import { Field, Notice, Select, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { OpenState } from './actions';

export function NewSupportForm({ action, topics, errands, defaultErrandId }: {
  action: (s: OpenState, f: FormData) => Promise<OpenState>; topics: readonly string[]; errands: { id: string; title: string }[]; defaultErrandId: string | null;
}) {
  const t = useTranslations('support');
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction)} className="mt-4 flex flex-col gap-4" data-testid="support-new">
      {state?.error ? <Notice tone="danger">{state.error}</Notice> : null}
      <Field id="topic" label={t('topicLabel')}>
        <Select id="topic" name="topic" required defaultValue={defaultErrandId ? 'errand' : ''}>
          <option value="" disabled>—</option>
          {topics.map((k) => <option key={k} value={k}>{t(`topics.${k}`)}</option>)}
        </Select>
      </Field>
      {errands.length ? (
        <Field id="errandId" label={t('errandLabel')} hint={t('errandHint')}>
          <Select id="errandId" name="errandId" defaultValue={defaultErrandId ?? ''}>
            <option value="">{t('noErrand')}</option>
            {errands.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
          </Select>
        </Field>
      ) : null}
      <Field id="support-body" label={t('messageLabel')}>
        <Textarea id="support-body" name="body" required maxLength={MESSAGE_MAX} placeholder={t('messagePlaceholder')} />
      </Field>
      <SubmitButton className="self-start" disabled={pending}>{t('start')}</SubmitButton>
    </form>
  );
}
