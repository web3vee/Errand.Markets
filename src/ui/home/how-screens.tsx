import Image from 'next/image';
import { IconChat, IconCheckCircle, IconLock, IconPencil, IconUserCheck } from '@/ui/icons';

export type HowStep = 'post' | 'offers' | 'pay' | 'track' | 'confirm';

const sizes = '(min-width: 1024px) 13rem, (min-width: 640px) 40vw, 80vw';
const img = 'h-auto w-full rounded-[0.9rem] border border-line';

const icons = { post: IconPencil, offers: IconUserCheck, pay: IconLock, track: IconChat, confirm: IconCheckCircle } as const;

/**
 * A real screenshot of the app at one step, in a phone frame with the step's icon.
 * The images come from scripts/how-screens (re-run it after UI changes). Decorative:
 * the step's title and body carry the meaning.
 */
export function HowScreen({ step }: { step: HowStep }) {
  const Icon = icons[step];
  return (
    <div aria-hidden className="how-screen relative mx-auto w-full max-w-[13rem]">
      <span className="how-icon absolute -top-3 end-[-0.5rem] z-10 inline-flex size-10 items-center justify-center rounded-full bg-accent text-accent-ink shadow-[0_6px_16px_-6px_rgb(0_0_0/0.35)]">
        <Icon width={20} height={20} />
      </span>
      <div className="overflow-hidden rounded-[1.25rem] border border-line-strong bg-surface p-1.5 shadow-[0_12px_32px_-18px_rgb(0_0_0/0.35)]">
        {/* Light and dark captures; the browser only downloads the one that is displayed. */}
        <Image src={`/how/${step}.webp`} alt="" width={540} height={960} sizes={sizes} className={`${img} block dark:hidden`} />
        <Image src={`/how/${step}-dark.webp`} alt="" width={540} height={960} sizes={sizes} className={`${img} hidden dark:block`} />
      </div>
    </div>
  );
}
