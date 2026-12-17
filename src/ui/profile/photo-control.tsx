'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState, useTransition } from 'react';
import { Notice } from '@/ui/forms/fields';
import { uploadImage } from '@/ui/forms/image-upload';
import { Avatar } from '@/ui/primitives/avatar';
import { Button, buttonVariants } from '@/ui/primitives/button';
import { cn } from '@/lib/cn';

type Result = { error?: string } | null;
const KNOWN = ['too_large', 'unsupported', 'rate_limited'] as const;

/**
 * Profile photo: pick, upload (downscaled on the device; the server crops it square and strips
 * metadata), then set. Works with the keyboard: the file input is a real, focusable control.
 */
export function PhotoControl({ mediaId, name, setPhoto, removePhoto, showAvatar = true }: {
  mediaId: string | null; name: string | null;
  /** Off where the page already shows the photo nearby (Account header). */
  showAvatar?: boolean;
  setPhoto: (mediaId: string) => Promise<Result>; removePhoto: () => Promise<Result>;
}) {
  const t = useTranslations('profilePhoto');
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, start] = useTransition();
  const done = (r: Result) => { if (r?.error) setError(r.error); else { setError(null); start(() => router.refresh()); } };

  async function onPick(file: File | undefined) {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const up = await uploadImage(file, 'avatar');
      if ('error' in up) { setError(t(`errors.${(KNOWN as readonly string[]).includes(up.error) ? up.error : 'upload_failed'}` as never)); return; }
      done(await setPhoto(up.id));
    } catch {
      setError(t('errors.upload_failed'));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  }

  async function onRemove() {
    setBusy(true); setError(null);
    try { done(await removePhoto()); } finally { setBusy(false); }
  }

  return (
    <div className="flex flex-col gap-3" data-testid="photo-control">
      <div className="flex flex-wrap items-center gap-4">
        {showAvatar ? <Avatar mediaId={mediaId} name={name} size="lg" className={cn(busy && 'opacity-50')} /> : null}
        <div className="flex flex-wrap gap-2">
          <input ref={input} id={id} type="file" accept="image/jpeg,image/png,image/webp" className="peer sr-only" disabled={busy}
            onChange={(e) => onPick(e.target.files?.[0])} data-testid="photo-input" />
          <label htmlFor={id} aria-disabled={busy}
            className={cn(buttonVariants({ variant: 'secondary' }), 'cursor-pointer peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus', busy && 'pointer-events-none opacity-50')}>
            {busy ? t('uploading') : mediaId ? t('change') : t('add')}
          </label>
          {mediaId ? <Button type="button" variant="ghost" onClick={onRemove} disabled={busy}>{t('remove')}</Button> : null}
        </div>
      </div>
      <p className="text-small text-ink-3">{t('hint')}</p>
      {error ? <Notice tone="danger">{error}</Notice> : null}
    </div>
  );
}
