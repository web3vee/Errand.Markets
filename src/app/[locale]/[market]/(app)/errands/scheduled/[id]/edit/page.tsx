import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { utcToZonedLocal } from '@/lib/time';
import { minorToInput } from '@/modules/errands/domain/amount';
import { WINDOW_CHOICES } from '@/modules/schedules/domain/schedule';
import { scheduleForEdit } from '@/modules/schedules/service';
import { defaultDb, requireAccount } from '@/server/context';
import { tzLabel } from '@/server/format';
import { Checkbox, Field, Input, Notice, Select, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Container } from '@/ui/primitives/container';
import { editScheduleAction } from '../../actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('scheduled.editTitle') };
}

/**
 * Edit a schedule in place (docs/architecture/19): title, details, price, time window, and when it runs.
 * Places, items and the team stay as they are (stop it and schedule a new one to change those).
 */
export default async function EditSchedule({ params, searchParams }: { params: Promise<{ locale: string; market: string; id: string }>; searchParams: Promise<{ err?: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  const list = `/${locale}/${slug}/errands/scheduled`;
  const { session, market } = await requireAccount(locale, slug, `${list}/${id}/edit`);
  const s = await scheduleForEdit(defaultDb(), session.claims, id);
  if (!s) notFound();
  const t = await getTranslations();
  const err = (await searchParams).err;
  const tz = tzLabel(market.timezone, market.formatLocale);
  const dayName = (iso: number) => new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, iso)));
  const message = !err ? null
    : t.has(`scheduled.errors.${err}`) ? t(`scheduled.errors.${err}` as never)
    : t.has(`post.errors.schedule_${err}`) ? t(`post.errors.schedule_${err}` as never)
    : t.has(`post.errors.${err}`) ? t(`post.errors.${err}` as never, { amount: '', labels: '', kinds: '' } as never) : t('common.error');
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={list} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('scheduled.editTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('scheduled.editLead')}</p>
      {message ? <div className="mt-4"><Notice tone="danger">{message}</Notice></div> : null}
      <form action={editScheduleAction.bind(null, locale, slug, s.id)} className="mt-8 flex flex-col gap-6">
        <input type="hidden" name="kind" value={s.kind} />
        <Field id="title" label={t('post.titleLabel')}><Input id="title" name="title" required minLength={3} maxLength={80} defaultValue={s.template.title} /></Field>
        <Field id="description" label={t('post.description')}><Textarea id="description" name="description" maxLength={2000} defaultValue={s.template.description} /></Field>
        <Field id="price" label={t('post.price')}>
          <Input id="price" name="price" inputMode="decimal" required className="max-w-[12rem]" defaultValue={minorToInput(BigInt(s.template.priceMinor), market.currency.minorUnit, market.formatLocale)} />
        </Field>
        {s.kind === 'once' ? (
          <Field id="liveAt" label={t('post.liveAtLabel', { tz })}>
            <Input id="liveAt" name="liveAt" type="datetime-local" required className="max-w-[18rem]" defaultValue={utcToZonedLocal(s.nextRunAt ?? s.firstRunAt, market.timezone)} />
          </Field>
        ) : (
          <>
            <fieldset>
              <legend className="text-small font-medium">{t('post.liveDays')}</legend>
              <div className="mt-2 flex flex-wrap gap-2">
                {[1, 2, 3, 4, 5, 6, 7].map((d) => <Checkbox key={d} name="liveDays" value={String(d)} label={dayName(d)} defaultChecked={(s.weekdays ?? []).includes(d)} />)}
              </div>
            </fieldset>
            <Field id="liveTime" label={t('post.liveTimeLabel', { tz })}>
              <Input id="liveTime" name="liveTime" type="time" required className="max-w-[10rem]" defaultValue={s.localTime ?? ''} />
            </Field>
            <Field id="liveUntil" label={t('post.liveUntilLabel')} hint={t('post.liveUntilHint')}>
              <Input id="liveUntil" name="liveUntil" type="date" className="max-w-[12rem]" defaultValue={s.untilDate ?? ''} aria-describedby="liveUntil-hint" />
            </Field>
          </>
        )}
        <Field id="windowMinutes" label={t('post.doneWithin')}>
          <Select id="windowMinutes" name="windowMinutes" defaultValue={s.template.windowMinutes ? String(s.template.windowMinutes) : ''} className="max-w-[18rem]">
            {WINDOW_CHOICES.map((m) => <option key={m ?? 'asap'} value={m ?? ''}>{m ? t('post.withinHours', { hours: m / 60 }) : t('post.asap')}</option>)}
          </Select>
        </Field>
        <p className="text-small text-ink-3">{t('scheduled.editHelp')}</p>
        <span><SubmitButton size="lg">{t('scheduled.save')}</SubmitButton></span>
      </form>
    </Container>
  );
}
