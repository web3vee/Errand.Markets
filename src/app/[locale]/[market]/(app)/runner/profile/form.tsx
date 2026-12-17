'use client';

import { useTranslations } from 'next-intl';
import { useActionState } from 'react';
import { Checkbox, Field, Input, Notice, Radio, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { FormState } from '../../sign-in/actions';

type Props = {
  action: (s: FormState, f: FormData) => Promise<FormState>;
  areas: { id: string; name: string }[];
  skills: { id: string; name: string }[];
  initial: { bio: string | null; vehicle: string; areaIds: string[]; skillIds: string[]; emergencyName: string | null; emergencyPhone: string | null };
  /** Verified Runners are editing ("Save changes"); new Runners carry on to verification. */
  editing: boolean;
};

const section = 'scroll-mt-24 border-t border-line pt-8';
const sectionTitle = 'text-h3';

export function RunnerProfileForm({ action, areas, skills, initial, editing }: Props) {
  const t = useTranslations('runnerOnboarding');
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction)} className="flex flex-col gap-10" data-testid="runner-profile-form">
      {state?.error ? <Notice tone="danger">{state.error}</Notice> : null}

      <section aria-labelledby="about-h" className={section}>
        <h2 id="about-h" className={sectionTitle}>{t('aboutTitle')}</h2>
        <Field id="bio" label={t('bio')} hint={t('bioHint')} className="mt-5 scroll-mt-24">
          <Textarea id="bio" name="bio" maxLength={280} defaultValue={initial.bio ?? ''} aria-describedby="bio-hint" rows={4} />
        </Field>
      </section>

      <section aria-labelledby="work-h" className={`${section} flex flex-col gap-8`}>
        <h2 id="work-h" className={sectionTitle}>{t('workTitle')}</h2>
        <fieldset id="areas" className="scroll-mt-24">
          <legend className="text-small font-medium">{t('areas')}</legend>
          <p className="mt-1 text-small text-ink-3">{t('areasHint')}</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {areas.map((a) => <Checkbox key={a.id} name="areas" value={a.id} defaultChecked={initial.areaIds.includes(a.id)} label={a.name} />)}
          </div>
        </fieldset>
        {skills.length ? (
          <fieldset id="skills" className="scroll-mt-24">
            <legend className="text-small font-medium">{t('skills')}</legend>
            <p className="mt-1 text-small text-ink-3">{t('skillsHint')}</p>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {skills.map((s) => <Checkbox key={s.id} name="skills" value={s.id} defaultChecked={initial.skillIds.includes(s.id)} label={s.name} />)}
            </div>
          </fieldset>
        ) : null}
        <fieldset>
          <legend className="text-small font-medium">{t('vehicle')}</legend>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {(['none', 'bicycle', 'motorbike', 'car'] as const).map((v) => (
              <Radio key={v} name="vehicle" value={v} defaultChecked={initial.vehicle === v} label={t(`vehicles.${v}`)} required />
            ))}
          </div>
        </fieldset>
      </section>

      <section id="emergency" aria-labelledby="emergency-h" className={section}>
        <h2 id="emergency-h" className={sectionTitle}>{t('emergencyTitle')}</h2>
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <Field id="emergencyName" label={t('emergencyName')}><Input id="emergencyName" name="emergencyName" maxLength={60} defaultValue={initial.emergencyName ?? ''} autoComplete="off" /></Field>
          <Field id="emergencyPhone" label={t('emergencyPhone')}><Input id="emergencyPhone" name="emergencyPhone" type="tel" inputMode="tel" dir="ltr" className="text-start" defaultValue={initial.emergencyPhone ?? ''} /></Field>
        </div>
      </section>

      <div className="border-t border-line pt-6">
        <SubmitButton size="lg" disabled={pending}>{editing ? t('saveChanges') : t('save')}</SubmitButton>
      </div>
    </form>
  );
}
