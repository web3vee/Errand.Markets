'use client';

import { useTranslations } from 'next-intl';
import { useActionState } from 'react';
import { Field, Input, Notice, Select } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { BankState } from './actions';

export function BankForm({ action, banks }: { action: (s: BankState, f: FormData) => Promise<BankState>; banks: { code: string; name: string }[] }) {
  const t = useTranslations('earnings');
  const [state, formAction, pending] = useActionState(action, null);
  const picker = banks.length > 0;
  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction)} className="flex flex-col gap-4">
      {picker ? (
        <Field id="bankCode" label={t('bank')}>
          <Select id="bankCode" name="bankCode" required defaultValue="">
            {[<option key="" value="" disabled>{t('chooseBank')}</option>, ...banks.map((b) => <option key={b.code} value={b.code}>{b.name}</option>)]}
          </Select>
        </Field>
      ) : (
        <>
          <Field id="bankName" label={t('bankName')}><Input id="bankName" name="bankName" required maxLength={80} /></Field>
          <Field id="branchCode" label={t('branch')}><Input id="branchCode" name="branchCode" maxLength={20} dir="ltr" className="text-start" /></Field>
        </>
      )}
      <Field id="accountNumber" label={t('accountNumber')}>
        <Input id="accountNumber" name="accountNumber" required inputMode="numeric" autoComplete="off" maxLength={24} dir="ltr" className="text-start tabular-nums" />
      </Field>
      {picker ? <p className="text-small text-ink-3">{t('nameHint')}</p> : (
        <Field id="accountName" label={t('accountName')}><Input id="accountName" name="accountName" required maxLength={120} /></Field>
      )}
      {state?.error ? <Notice tone="danger">{state.error}</Notice> : null}
      <SubmitButton className="self-start" disabled={pending}>{t('save')}</SubmitButton>
    </form>
  );
}
