'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useActionState, useState } from 'react';
import { Checkbox, Field, Input, Notice, Select, Textarea } from '@/ui/forms/fields';
import { emptyLocation, LocationFields, type AreaOption, type LocationValue, type SavedPlaceOption } from '@/ui/forms/location-fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { submitWithoutReset } from '@/ui/forms/submit-without-reset';
import type { EditState } from '../../actions';

type Item = { name: string; qty: number; price: string };
type PickupKind = 'pickup' | 'purchase' | 'collect';
export type ScheduleFormValues = {
  kind: 'once' | 'weekly';
  title: string; description: string; price: string; windowMinutes: number | null;
  liveAt: string; weekdays: number[]; localTime: string; untilDate: string;
  requiresPurchase: boolean; items: Item[];
  pickup: { kind: PickupKind; value: LocationValue } | null; dropoff: LocationValue;
  offerFirstTo: string | null;
};
type Props = {
  action: (s: EditState, f: FormData) => Promise<EditState>;
  initial: ScheduleFormValues;
  /** Whether this schedule's category allows buying items. */
  purchaseAllowed: boolean;
  areas: AreaOption[]; savedPlaces: SavedPlaceOption[];
  /** Saved Runners (17); `available: false` is shown only when the schedule already has them. */
  savedRunners: { id: string; name: string; available: boolean }[]; offerMinutes: number;
  windowChoices: (number | null)[]; timezoneLabel: string; currencySymbol: string;
  /** Texts from the `scheduled` namespace, which isn't sent to the browser. `unavailable` labels a saved Runner who can't take errands now. */
  copy: { save: string; help: string; unavailable: Record<string, string> };
};

/**
 * Edit a scheduled errand in place (docs/architecture/19): what's posted (title, details, price, items,
 * places, saved Runner, time window) and when. Its kind, category and team stay as they are.
 */
export function ScheduleEditForm(p: Props) {
  const t = useTranslations('post');
  const locale = useLocale();
  const [state, formAction, pending] = useActionState(p.action, null);
  const [buying, setBuying] = useState(p.initial.requiresPurchase);
  const [items, setItems] = useState<Item[]>(p.initial.items.length ? p.initial.items : [{ name: '', qty: 1, price: '' }]);
  const [hasPickup, setHasPickup] = useState(!!p.initial.pickup);
  const [pickupKind, setPickupKind] = useState<PickupKind>(p.initial.pickup?.kind ?? 'pickup');
  const [pickup, setPickup] = useState<LocationValue>(p.initial.pickup?.value ?? emptyLocation());
  const [dropoff, setDropoff] = useState<LocationValue>(p.initial.dropoff);
  const [weekdays, setWeekdays] = useState<number[]>(p.initial.weekdays);
  const requiresPurchase = buying && p.purchaseAllowed;
  const dayName = (iso: number) => new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, iso))); // 1 Jan 2024 was a Monday
  const runners = p.savedRunners.filter((r) => r.available || r.id === p.initial.offerFirstTo);

  const toStop = (kind: string, v: LocationValue) => ({
    kind, serviceAreaId: v.serviceAreaId, lat: v.lat, lng: v.lng, pinSource: v.pinSource, landmark: v.landmark,
    contactName: v.contactName || null, contactPhone: v.contactPhone || null, instructions: v.instructions || null,
  });
  const field = (form: HTMLFormElement, name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value ?? '';
  const buildPayload = (form: HTMLFormElement) => JSON.stringify({
    title: field(form, 'title'), description: field(form, 'description'), price: field(form, 'price'),
    windowMinutes: Number(field(form, 'windowMinutes')) || null,
    requiresPurchase, items: requiresPurchase ? items.filter((i) => i.name.trim()) : [],
    stops: [...(hasPickup ? [toStop(pickupKind, pickup)] : []), toStop('dropoff', dropoff)],
    offerFirstTo: field(form, 'offerFirstTo') || null,
    schedule: p.initial.kind === 'once' ? { kind: 'once', local: field(form, 'liveAt') }
      : { kind: 'weekly', weekdays, time: field(form, 'liveTime'), until: field(form, 'liveUntil') || null },
  });

  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction, (form) => { (form.elements.namedItem('payload') as HTMLInputElement).value = buildPayload(form); })}
      className="mt-8 flex flex-col gap-10" data-testid="schedule-edit">
      <input type="hidden" name="payload" />
      {state?.error ? <Notice tone="danger">{state.error}</Notice> : null}

      <div className="flex flex-col gap-5">
        <Field id="title" label={t('titleLabel')}><Input id="title" name="title" required minLength={3} maxLength={80} defaultValue={p.initial.title} /></Field>
        <Field id="description" label={t('description')}><Textarea id="description" name="description" maxLength={2000} defaultValue={p.initial.description} /></Field>
        <Field id="price" label={t('price')}>
          <Input id="price" name="price" inputMode="decimal" required dir="ltr" className="max-w-[12rem] text-start" defaultValue={p.initial.price} />
        </Field>
      </div>

      {p.purchaseAllowed ? (
        <fieldset className="flex flex-col gap-4" data-testid="schedule-items">
          <legend className="sr-only">{t('items')}</legend>
          <Checkbox checked={buying} onChange={(e) => setBuying(e.target.checked)} label={t('buying')} />
          {buying ? (
            <>
              <p className="text-small text-ink-3">{t('itemsHint')}</p>
              <ul className="flex flex-col gap-3">
                {items.map((it, i) => (
                  <li key={i} className="grid grid-cols-[minmax(0,1fr)_4.5rem] gap-2 sm:grid-cols-[minmax(0,1fr)_4.5rem_9rem_auto] sm:items-end">
                    <Field id={`item-${i}-name`} label={t('itemName')}><Input id={`item-${i}-name`} value={it.name} maxLength={80} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} /></Field>
                    <Field id={`item-${i}-qty`} label={t('itemQty')}><Input id={`item-${i}-qty`} type="number" min={1} max={999} inputMode="numeric" value={it.qty} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, qty: Math.max(1, Number(e.target.value) || 1) } : x)))} /></Field>
                    <Field id={`item-${i}-price`} label={`${t('itemPrice')} (${p.currencySymbol})`} className="col-span-2 sm:col-span-1"><Input id={`item-${i}-price`} inputMode="decimal" dir="ltr" className="text-start" value={it.price} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} /></Field>
                    {items.length > 1 ? <button type="button" className="min-h-11 rounded-md px-3 text-small text-ink-2 underline hover:text-ink" onClick={() => setItems(items.filter((_, j) => j !== i))}>{t('removeItem')}</button> : <span />}
                  </li>
                ))}
              </ul>
              {items.length < 30 ? (
                <span><button type="button" className="inline-flex min-h-11 items-center rounded-md border border-line-strong px-4 text-small font-medium hover:bg-sunken" onClick={() => setItems([...items, { name: '', qty: 1, price: '' }])}>{t('addItem')}</button></span>
              ) : null}
            </>
          ) : null}
        </fieldset>
      ) : null}

      <fieldset className="flex flex-col gap-4">
        <legend className="text-h3">{t('pickupTitle')}</legend>
        <Checkbox checked={hasPickup} onChange={(e) => setHasPickup(e.target.checked)} label={t('pickupToggle')} />
        {hasPickup ? (
          <>
            <Field id="pickup-kind" label={t('pickupKind')}>
              <Select id="pickup-kind" value={pickupKind} onChange={(e) => setPickupKind(e.target.value as PickupKind)}>
                <option value="pickup">{t('pickupKindPickup')}</option>
                {requiresPurchase ? <option value="purchase">{t('pickupKindPurchase')}</option> : null}
                <option value="collect">{t('pickupKindCollect')}</option>
              </Select>
            </Field>
            <LocationFields id="pickup" value={pickup} onChange={setPickup} areas={p.areas} saved={p.savedPlaces} />
          </>
        ) : null}
      </fieldset>

      <fieldset className="flex flex-col gap-4">
        <legend className="text-h3">{t('dropoffTitle')}</legend>
        <LocationFields id="dropoff" value={dropoff} onChange={setDropoff} areas={p.areas} saved={p.savedPlaces} />
      </fieldset>

      <div className="flex flex-col gap-5">
        {p.initial.kind === 'once' ? (
          <Field id="liveAt" label={t('liveAtLabel', { tz: p.timezoneLabel })}>
            <Input id="liveAt" name="liveAt" type="datetime-local" required className="max-w-[18rem]" defaultValue={p.initial.liveAt} />
          </Field>
        ) : (
          <>
            <fieldset>
              <legend className="text-small font-medium">{t('liveDays')}</legend>
              <div className="mt-2 flex flex-wrap gap-2">
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <Checkbox key={d} name="liveDays" value={String(d)} label={dayName(d)} checked={weekdays.includes(d)}
                    onChange={(e) => setWeekdays((w) => (e.target.checked ? [...w, d].sort((a, b) => a - b) : w.filter((x) => x !== d)))} />
                ))}
              </div>
            </fieldset>
            <Field id="liveTime" label={t('liveTimeLabel', { tz: p.timezoneLabel })}>
              <Input id="liveTime" name="liveTime" type="time" required className="max-w-[10rem]" defaultValue={p.initial.localTime} />
            </Field>
            <Field id="liveUntil" label={t('liveUntilLabel')} hint={t('liveUntilHint')}>
              <Input id="liveUntil" name="liveUntil" type="date" className="max-w-[12rem]" defaultValue={p.initial.untilDate} aria-describedby="liveUntil-hint" />
            </Field>
          </>
        )}
        <Field id="windowMinutes" label={t('doneWithin')}>
          <Select id="windowMinutes" name="windowMinutes" defaultValue={p.initial.windowMinutes ? String(p.initial.windowMinutes) : ''} className="max-w-[18rem]">
            {p.windowChoices.map((m) => <option key={m ?? 'asap'} value={m ?? ''}>{m ? t('withinHours', { hours: m / 60 }) : t('asap')}</option>)}
          </Select>
        </Field>
      </div>

      {runners.length ? (
        <Field id="offerFirstTo" label={t('offerFirstTo')} hint={t('offerFirstToHint', { minutes: p.offerMinutes })}>
          <Select id="offerFirstTo" name="offerFirstTo" defaultValue={p.initial.offerFirstTo ?? ''} className="max-w-[24rem]" aria-describedby="offerFirstTo-hint">
            <option value="">{t('offerFirstToNobody')}</option>
            {runners.map((r) => <option key={r.id} value={r.id}>{r.available ? r.name : p.copy.unavailable[r.id] ?? r.name}</option>)}
          </Select>
        </Field>
      ) : null}

      <p className="text-small text-ink-3">{p.copy.help}</p>
      <span><SubmitButton size="lg" disabled={pending || (p.initial.kind === 'weekly' && weekdays.length === 0)}>{p.copy.save}</SubmitButton></span>
    </form>
  );
}
