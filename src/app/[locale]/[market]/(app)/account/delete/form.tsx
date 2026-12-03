'use client';

import { useTranslations } from 'next-intl';
import { useActionState } from 'react';
import { Checkbox, Notice } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import type { DeleteState } from './actions';

export function DeleteAccountForm({ action }: { action: (s: DeleteState, f: FormData) => Promise<DeleteState> }) {
  const t = useTranslations('accountDelete');
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form action={formAction} className="flex flex-col gap-4">
      <Checkbox name="confirm" value="yes" required label={t('confirmLabel')} />
      {state?.error === 'confirm' ? <Notice tone="danger">{t('confirmRequired')}</Notice> : null}
      {state?.blockers?.length ? (
        <Notice tone="danger" title={t('blockedTitle')}>
          <ul className="list-disc ps-5">{state.blockers.map((b) => <li key={b}>{t(`blockers.${b}`)}</li>)}</ul>
        </Notice>
      ) : null}
      <SubmitButton variant="ink" className="self-start" disabled={pending}>{t('submit')}</SubmitButton>
    </form>
  );
}
