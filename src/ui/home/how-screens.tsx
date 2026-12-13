import type { ReactNode } from 'react';
import { getTranslations } from 'next-intl/server';
import { IconCamera, IconChat, IconCheck, IconCheckCircle, IconLock, IconPencil, IconPin, IconUserCheck } from '@/ui/icons';

export type HowStep = 'post' | 'offers' | 'pay' | 'track' | 'confirm';

export const howStepIcons = { post: IconPencil, offers: IconUserCheck, pay: IconLock, track: IconChat, confirm: IconCheckCircle } as const;

/**
 * A drawn "screenshot" of the app at one step — a mini phone screen built from tokens, so it stays
 * crisp, localized and themed. Decorative: the step's title and body carry the meaning.
 */
export async function HowScreen({ step, symbol, area }: { step: HowStep; symbol: string; area: string | null }) {
  const t = await getTranslations('how.screens');
  const Icon = howStepIcons[step];
  return (
    <div aria-hidden className="how-screen relative mx-auto w-full max-w-[13rem]">
      <span className="how-icon absolute -top-3 end-[-0.5rem] z-10 inline-flex size-10 items-center justify-center rounded-full bg-accent text-accent-ink shadow-[0_6px_16px_-6px_rgb(0_0_0/0.35)]">
        <Icon width={20} height={20} />
      </span>
      <div className="overflow-hidden rounded-[1.25rem] border border-line-strong bg-surface p-1.5 shadow-[0_12px_32px_-18px_rgb(0_0_0/0.35)]">
        <div className="flex aspect-[9/13] flex-col rounded-[0.9rem] border border-line bg-bg">
          <div className="flex items-center justify-between px-3 pt-2 text-[0.55rem] tabular-nums text-ink-3">
            <span>9:41</span>
            <span className="h-1 w-8 rounded-full bg-line-strong" />
            <span className="w-6" />
          </div>
          <div className="flex flex-1 flex-col gap-2 p-3 text-[0.7rem] leading-snug">{screens[step]({ t, symbol, area })}</div>
        </div>
      </div>
    </div>
  );
}

type T = Awaited<ReturnType<typeof getTranslations<'how.screens'>>>;
type Ctx = { t: T; symbol: string; area: string | null };

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <div>
    <p className="text-[0.6rem] text-ink-3">{label}</p>
    <div className="mt-0.5 flex min-h-7 items-center gap-1.5 rounded-md border border-line bg-surface px-2">{children}</div>
  </div>
);
const Cta = ({ children }: { children: ReactNode }) => (
  <div className="mt-auto flex min-h-8 items-center justify-center rounded-md bg-ink font-medium text-bg">{children}</div>
);
const Avatar = () => (
  <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[0.65rem] font-semibold text-accent-text">AO</span>
);

const screens: Record<HowStep, (c: Ctx) => ReactNode> = {
  post: ({ t, symbol, area }) => (
    <>
      <p className="text-[0.8rem] font-semibold">{t('post.heading')}</p>
      <Field label={t('post.field')}>{t('post.errand')}</Field>
      {area ? <Field label={t('post.where')}><IconPin width={12} height={12} className="text-accent" />{area}</Field> : null}
      <Field label={t('post.price')}><span className="font-semibold">{symbol}</span><span className="how-caret h-3 w-px bg-ink" /></Field>
      <Cta>{t('post.button')}</Cta>
    </>
  ),
  offers: ({ t }) => (
    <>
      <p className="text-[0.8rem] font-semibold">{t('post.errand')}</p>
      <div className="mt-1 rounded-md border border-line bg-surface p-2">
        <div className="flex items-center gap-2">
          <Avatar />
          <div className="min-w-0">
            <p className="flex items-center gap-1 font-medium">{t('offers.runner')} <IconCheckCircle width={11} height={11} className="text-accent" /></p>
            <p className="text-[0.6rem] text-ink-3">{t('offers.distance')}</p>
          </div>
        </div>
        <p className="mt-2 inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[0.6rem] font-medium text-accent-text">
          <IconCheck width={10} height={10} /> {t('offers.status')}
        </p>
      </div>
      <div className="rounded-md border border-dashed border-line p-2 text-[0.6rem] text-ink-3">{t('offers.others')}</div>
    </>
  ),
  pay: ({ t, symbol }) => (
    <>
      <p className="text-[0.8rem] font-semibold">{t('pay.heading')}</p>
      <div className="my-auto flex flex-col items-center gap-2 text-center">
        <span className="inline-flex size-12 items-center justify-center rounded-full bg-accent-soft text-accent-text"><IconLock width={22} height={22} /></span>
        <p className="text-[1.1rem] font-semibold">{symbol} ••••</p>
        <p className="text-[0.6rem] text-ink-2">{t('pay.status')}</p>
      </div>
      <Cta>{t('pay.button')}</Cta>
    </>
  ),
  track: ({ t }) => (
    <>
      <div className="flex items-center gap-2 border-b border-line pb-2"><Avatar /><p className="font-medium">{t('offers.runner')}</p></div>
      <p className="max-w-[85%] self-start rounded-md rounded-ss-none bg-sunken px-2 py-1">{t('track.runner')}</p>
      <p className="max-w-[85%] self-end rounded-md rounded-se-none bg-accent px-2 py-1 text-accent-ink">{t('track.you')}</p>
      <div className="flex max-w-[85%] items-center gap-1.5 self-start rounded-md border border-line bg-surface p-1.5 text-[0.6rem]">
        <span className="inline-flex size-7 items-center justify-center rounded-sm bg-sunken text-ink-2"><IconCamera width={14} height={14} /></span>
        {t('track.proof')}
      </div>
    </>
  ),
  confirm: ({ t }) => (
    <>
      <p className="text-[0.8rem] font-semibold">{t('post.errand')}</p>
      <div className="flex items-center gap-1.5 rounded-md border border-line bg-surface p-1.5 text-[0.6rem]">
        <span className="inline-flex size-7 items-center justify-center rounded-sm bg-sunken text-ink-2"><IconCamera width={14} height={14} /></span>
        {t('track.proof')}
      </div>
      <div className="my-auto flex flex-col items-center gap-1.5 text-center">
        <span className="how-check inline-flex size-12 items-center justify-center rounded-full bg-accent text-accent-ink"><IconCheck width={24} height={24} /></span>
        <p className="font-semibold">{t('confirm.done')}</p>
      </div>
      <Cta>{t('confirm.button')}</Cta>
    </>
  ),
};
