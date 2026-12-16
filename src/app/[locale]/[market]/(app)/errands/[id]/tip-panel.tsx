import { getTranslations } from 'next-intl/server';
import { TIP_NOTE_MAX, tipPresets, tipWindowOpen } from '@/modules/payments/domain/tips';
import { Field, Input, Radio, Textarea } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';
import { tipAction } from './tip-actions';

type E = { id: string; status: string; runnerId: string | null; confirmedAt: Date | null; priceMinor: bigint };
type Tip = { status: string; amountMinor: bigint; note: string | null } | null;

/**
 * Tips on the errand page (docs/architecture/20). The customer can add one in the 14 days after
 * confirming; the Runner sees what they were given. No commission is taken.
 */
export async function TipPanel({ e, role, tip, cap, minorUnit, fmt, otherName, locale, slug }: {
  e: E; role: 'customer' | 'runner'; tip: Tip; cap: bigint; minorUnit: number; fmt: (m: bigint) => string; otherName: string; locale: string; slug: string;
}) {
  const t = await getTranslations('tips');
  if (tip?.status === 'paid') {
    return (
      <section id="tip" className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="tip-paid">
        <h2 className="text-h3">{role === 'customer' ? t('youTipped', { amount: fmt(tip.amountMinor), name: otherName }) : t('youWereTipped', { amount: fmt(tip.amountMinor) })}</h2>
        {tip.note ? <p className="mt-2 text-body" data-testid="tip-note">“{tip.note}”</p> : null}
        <p className="mt-1 text-small text-ink-2">{role === 'customer' ? t('thanks') : t('runnerNote')}</p>
      </section>
    );
  }
  if (role !== 'customer' || !tipWindowOpen(e, new Date())) return null;
  const presets = tipPresets(e.priceMinor, minorUnit, cap);
  return (
    <section id="tip" className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="tip" aria-labelledby="tip-h">
      <h2 id="tip-h" className="text-h3">{t('title', { name: otherName })}</h2>
      <p className="mt-1 text-small text-ink-2">{t('lead', { name: otherName })}</p>
      {tip?.status === 'pending' ? <p className="mt-2 text-small text-ink-2" data-testid="tip-pending">{t('pending', { amount: fmt(tip.amountMinor) })}</p> : null}
      <form action={tipAction.bind(null, locale, slug, e.id)} className="mt-3">
        <fieldset>
          <legend className="sr-only">{t('amount')}</legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {presets.map((p, i) => <Radio key={p.toString()} name="tip" value={p.toString()} defaultChecked={i === 0} label={fmt(p)} />)}
            <Radio name="tip" value="other" defaultChecked={presets.length === 0} label={t('other')} />
          </div>
        </fieldset>
        <Field id="tip-other" label={t('otherLabel', { max: fmt(cap) })} className="mt-3 max-w-60">
          <Input id="tip-other" name="tipOther" inputMode="decimal" autoComplete="off" />
        </Field>
        <Field id="tip-note" label={t('noteLabel', { name: otherName })} className="mt-3">
          <Textarea id="tip-note" name="tipNote" maxLength={TIP_NOTE_MAX} rows={2} />
        </Field>
        <p className="mt-2 text-small text-ink-3">{t('noFee')}</p>
        <Button type="submit" className="mt-3">{t('submit')}</Button>
      </form>
    </section>
  );
}
