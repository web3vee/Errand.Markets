'use client';

import { useTranslations } from 'next-intl';
import { useActionState, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Notice, Textarea } from '@/ui/forms/fields';
import { uploadImage } from '@/ui/forms/image-upload';
import { SubmitButton } from '@/ui/forms/submit-button';
import { MESSAGE_MAX } from '@/modules/messaging/domain/limits';
import { QUICK_REPLIES, type ChatPhase, type ChatRole } from '@/modules/messaging/domain/quick-replies';
import type { ChatMessage, SendState } from '../actions';

const POLL_MS = 3000;

/**
 * Live thread. Transport is polling (every 3 s while visible, immediately when the tab comes back);
 * when Supabase Realtime is configured the same component can subscribe to the private
 * `conversation:<id>` channel instead. Sent messages appear at once from the action's result.
 */
export function Thread({ conversationId, me, initial, initialHasOlder, initialOtherReadAt, readOnly, action, names, timeZone, locale, role, phase }: {
  conversationId: string; me: string; initial: ChatMessage[]; initialHasOlder: boolean; initialOtherReadAt: string | null; readOnly: boolean;
  action: (s: SendState, f: FormData) => Promise<SendState>; names: Record<string, string>; timeZone: string; locale: string;
  role: ChatRole | null; phase: ChatPhase;
}) {
  const t = useTranslations('chat');
  const [msgs, setMsgs] = useState<ChatMessage[]>(initial);
  const [hasOlder, setHasOlder] = useState(initialHasOlder);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [otherReadAt, setOtherReadAt] = useState<string | null>(initialOtherReadAt);
  const [closed, setClosed] = useState(readOnly);
  const [state, formAction] = useActionState(action, null);
  const [photo, setPhoto] = useState<{ id: string; preview: string } | null>(null);
  const [uploadError, setUploadError] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [text, setText] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lastId = useRef<string | null>(initial.at(-1)?.id ?? null);

  const merge = useCallback((incoming: ChatMessage[]) => {
    if (!incoming.length) return;
    setMsgs((m) => {
      const seen = new Set(m.map((x) => x.id));
      const next = [...m, ...incoming.filter((x) => !seen.has(x.id))].sort((a, b) => (a.id < b.id ? -1 : 1));
      lastId.current = next.at(-1)?.id ?? null;
      return next;
    });
  }, []);

  // Poll for new messages, read receipts and closure.
  useEffect(() => {
    let stop = false;
    let busy = false;
    const tick = async () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      const after = lastId.current;
      const res = await fetch(`/api/conversations/${conversationId}/messages${after ? `?after=${after}` : ''}`, { cache: 'no-store' }).catch(() => null);
      busy = false;
      if (!res?.ok || stop) return;
      const json = (await res.json()) as { status: string; otherReadAt: string | null; messages: ChatMessage[] };
      merge(json.messages);
      setOtherReadAt(json.otherReadAt);
      setClosed(json.status !== 'open');
    };
    const h = setInterval(tick, POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => { stop = true; clearInterval(h); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', onVisible); };
  }, [conversationId, merge]);

  // After a successful send: show the message immediately and clear the composer.
  useEffect(() => {
    if (!state?.sentAt) return;
    if (state.message) { stickToBottom.current = true; merge([state.message]); }
    setText('');
    setPhoto(null);
    inputRef.current?.focus();
  }, [state?.sentAt, state?.message, merge]);

  // Follow new messages only when the reader is already at the bottom (don't yank them while reading history).
  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      stickToBottom.current = window.innerHeight + window.scrollY >= doc.scrollHeight - 160;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const newest = msgs.at(-1)?.id;
  useLayoutEffect(() => { if (stickToBottom.current) endRef.current?.scrollIntoView({ block: 'end' }); }, [newest]);

  const loadOlder = async () => {
    const first = msgs[0]?.id;
    if (!first) return;
    setLoadingOlder(true);
    const before = document.documentElement.scrollHeight;
    const res = await fetch(`/api/conversations/${conversationId}/messages?before=${first}`, { cache: 'no-store' }).catch(() => null);
    setLoadingOlder(false);
    if (!res?.ok) return;
    const json = (await res.json()) as { hasOlder: boolean; messages: ChatMessage[] };
    stickToBottom.current = false;
    setMsgs((m) => { const seen = new Set(m.map((x) => x.id)); return [...json.messages.filter((x) => !seen.has(x.id)), ...m]; });
    setHasOlder(json.hasOlder);
    // Keep the reader's place after older messages are inserted above.
    requestAnimationFrame(() => window.scrollBy(0, document.documentElement.scrollHeight - before));
  };

  // Enter sends on devices with a keyboard; Shift+Enter (and Enter on touch screens) adds a new line.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    if (!window.matchMedia('(pointer: fine)').matches) return;
    e.preventDefault();
    if (text.trim() || photo) formRef.current?.requestSubmit();
  };

  const sendQuick = (body: string) => {
    if (!formRef.current || !inputRef.current) return;
    inputRef.current.value = body;
    setText(body);
    formRef.current.requestSubmit();
  };

  const dayFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone });
  const timeFmt = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
  const dayKey = (iso: string) => dayFmt.format(new Date(iso));
  const lastMine = [...msgs].reverse().find((m) => m.senderId === me);
  const seen = !!(lastMine && otherReadAt && new Date(otherReadAt) >= new Date(lastMine.createdAt));
  const quick = role && !closed ? QUICK_REPLIES[role][phase] : [];
  const remaining = MESSAGE_MAX - text.length;

  return (
    <>
      {hasOlder ? (
        <div className="mt-6 flex justify-center">
          <button type="button" onClick={loadOlder} disabled={loadingOlder} className="inline-flex min-h-11 items-center rounded-md px-3 text-small underline disabled:opacity-60">
            {loadingOlder ? '…' : t('older')}
          </button>
        </div>
      ) : null}
      {msgs.length === 0 ? <p className="mt-8 text-center text-small text-ink-3">{t('startHint')}</p> : null}
      <ol ref={listRef} className="mt-6 flex flex-col gap-1.5" aria-live="polite" aria-relevant="additions" data-testid="messages">
        {msgs.map((m, i) => {
          const mine = m.senderId === me;
          const prev = msgs[i - 1];
          const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt);
          const grouped = !newDay && prev?.senderId === m.senderId && new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() < 5 * 60_000;
          return (
            <li key={m.id} className="flex flex-col">
              {newDay ? <p className="my-3 text-center text-micro text-ink-3" role="separator">{dayKey(m.createdAt)}</p> : null}
              <div className={`flex flex-col ${mine ? 'items-end' : 'items-start'} ${grouped ? '' : 'mt-2'}`}>
                <div className={`max-w-[85%] rounded-lg border px-3 py-2 ${mine ? 'border-accent bg-accent-soft' : 'border-line bg-surface'}`}>
                  <p className="sr-only">{mine ? t('you') : names[m.senderId]}:</p>
                  {m.body ? <p className="whitespace-pre-line break-words text-body">{m.body}</p> : null}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {m.mediaId ? <a href={`/api/media/${m.mediaId}`} target="_blank" rel="noopener"><img src={`/api/media/${m.mediaId}`} alt={t('photo')} loading="lazy" className="mt-1 max-h-60 rounded-md" /></a> : null}
                  <span className="mt-0.5 block text-end text-micro text-ink-3">{timeFmt.format(new Date(m.createdAt))}</span>
                </div>
                {mine && m.id === lastMine?.id ? (
                  <span className="mt-0.5 text-micro text-ink-3" data-testid="receipt">{seen ? t('seen') : t('sent')}</span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      <div ref={endRef} />
      {closed ? <div className="mt-6"><Notice>{t('readOnly')}</Notice></div> : (
        <form ref={formRef} action={formAction} className="sticky bottom-0 mt-6 flex flex-col gap-2 border-t border-line bg-bg py-3">
          {state?.error && !state.sentAt ? <Notice tone="danger">{state.error}</Notice> : null}
          {uploadError ? <Notice tone="danger">{t('uploadFailed')}</Notice> : null}
          {quick.length ? (
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="group" aria-label={t('quickReplies')}>
              {quick.map((k) => (
                <button key={k} type="button" onClick={() => sendQuick(t(`quick.${k}`))} className="min-h-9 shrink-0 rounded-full border border-line-strong bg-surface px-3 text-small hover:bg-sunken focus-visible:outline-2 focus-visible:outline-focus">
                  {t(`quick.${k}`)}
                </button>
              ))}
            </div>
          ) : null}
          {photo ? (
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={photo.preview} alt={t('photo')} className="size-14 rounded-md border border-line object-cover" />
              <button type="button" onClick={() => setPhoto(null)} className="inline-flex min-h-11 items-center px-2 text-small underline">{t('removePhoto')}</button>
            </div>
          ) : null}
          <input type="hidden" name="mediaId" value={photo?.id ?? ''} />
          <label htmlFor="body" className="sr-only">{t('placeholder')}</label>
          <Textarea
            ref={inputRef} id="body" name="body" maxLength={MESSAGE_MAX} placeholder={t('placeholder')} rows={2} className="min-h-14 resize-y"
            value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} enterKeyHint="send"
          />
          <div className="flex items-center justify-between gap-3">
            <label className="inline-flex min-h-11 cursor-pointer items-center rounded-md px-3 text-small underline focus-within:outline-2 focus-within:outline-focus">
              {uploading ? '…' : photo ? t('changePhoto') : t('attach')}
              <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" disabled={uploading} onChange={async (e) => {
                const f = e.target.files?.[0]; e.target.value = '';
                if (!f) return;
                setUploading(true); setUploadError(false);
                const r = await uploadImage(f, 'message_photo');
                setUploading(false);
                if ('id' in r) setPhoto({ id: r.id, preview: URL.createObjectURL(f) }); else setUploadError(true);
              }} />
            </label>
            <span className="flex items-center gap-3">
              {remaining < 200 ? <span className="text-micro text-ink-3" aria-live="polite">{remaining}</span> : null}
              <SubmitButton disabled={uploading || (!text.trim() && !photo)}>{t('send')}</SubmitButton>
            </span>
          </div>
        </form>
      )}
    </>
  );
}
