'use client';

import { useTranslations } from 'next-intl';
import { useActionState, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MESSAGE_MAX } from '@/modules/messaging/domain/limits';
import { QUICK_REPLIES, type ChatPhase, type ChatRole } from '@/modules/messaging/domain/quick-replies';
import { Notice, Textarea } from '@/ui/forms/fields';
import { uploadImage } from '@/ui/forms/image-upload';
import { SubmitButton } from '@/ui/forms/submit-button';
import { formatDuration } from './format';
import type { ChatMessage, SendState } from './types';
import { uploadAudio, VoiceRecorder } from './voice';

const POLL_MS = 3000;
/** Keystrokes within this window count as "still typing" for the heartbeat sent with each poll. */
const TYPING_IDLE_MS = 4000;

type Attachment = { kind: 'photo'; id: string; preview: string } | { kind: 'audio'; id: string; preview: string; durationMs: number };


/**
 * Live chat thread, shared by errand chats and support chats.
 * Transport is polling (every 3 s while visible, at once when the tab comes back or you start typing);
 * each poll also carries your typing heartbeat. Sent messages appear at once from the action's result.
 *
 * `perspective` decides which bubbles are "mine": `sender` (errand chats: my own messages),
 * `user` (a support thread seen by its user: everything they sent) or `staff` (the support console:
 * everything the team sent, labelled with who sent it).
 */
export function Thread({
  pollUrl, me, initial, initialHasOlder, initialOtherReadAt, initialOtherTyping = false, readOnly, action, names, timeZone, locale,
  role = null, phase = 'question', perspective = 'sender', otherName, emptyHint, initialContactGuard = false,
}: {
  pollUrl: string; me: string; initial: ChatMessage[]; initialHasOlder: boolean; initialOtherReadAt: string | null; initialOtherTyping?: boolean;
  readOnly: boolean; action: (s: SendState, f: FormData) => Promise<SendState>; names: Record<string, string>; timeZone: string; locale: string;
  role?: ChatRole | null; phase?: ChatPhase; perspective?: 'sender' | 'user' | 'staff'; otherName: string; emptyHint?: string;
  /** Errand chats before payment: contact details are refused, so say so up front. Updated by each poll. */
  initialContactGuard?: boolean;
}) {
  const t = useTranslations('chat');
  const [msgs, setMsgs] = useState<ChatMessage[]>(initial);
  const [hasOlder, setHasOlder] = useState(initialHasOlder);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [otherReadAt, setOtherReadAt] = useState<string | null>(initialOtherReadAt);
  const [otherTyping, setOtherTyping] = useState(initialOtherTyping);
  const [closed, setClosed] = useState(readOnly);
  const [contactGuard, setContactGuard] = useState(initialContactGuard);
  const [state, formAction] = useActionState(action, null);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [recording, setRecording] = useState(false);
  const [text, setText] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lastId = useRef<string | null>(initial.at(-1)?.id ?? null);
  const lastKeystroke = useRef(0);
  const sentTyping = useRef(false);
  const tickRef = useRef<() => Promise<void>>(async () => {});

  const isMine = useCallback((m: ChatMessage) => (perspective === 'sender' ? m.senderId === me : perspective === 'staff' ? !!m.fromStaff : !m.fromStaff), [perspective, me]);
  const url = (params: string) => `${pollUrl}${pollUrl.includes('?') ? '&' : '?'}${params}`;

  const merge = useCallback((incoming: ChatMessage[]) => {
    if (!incoming.length) return;
    setMsgs((m) => {
      const seen = new Set(m.map((x) => x.id));
      const next = [...m, ...incoming.filter((x) => !seen.has(x.id))].sort((a, b) => (a.id < b.id ? -1 : 1));
      lastId.current = next.at(-1)?.id ?? null;
      return next;
    });
  }, []);

  // Poll: new messages, receipts, the other side's typing, closure — and send our own typing heartbeat.
  useEffect(() => {
    let stop = false;
    let busy = false;
    const tick = async () => {
      if (busy || stop || document.visibilityState !== 'visible') return;
      busy = true;
      const typingNow = Date.now() - lastKeystroke.current < TYPING_IDLE_MS && !!inputRef.current?.value.trim();
      // Send "typing=1" while typing, and "typing=0" once when we stop (so the other side clears quickly).
      const typingParam = typingNow ? 'typing=1' : sentTyping.current ? 'typing=0' : '';
      const after = lastId.current;
      const params = [after ? `after=${after}` : '', typingParam].filter(Boolean).join('&');
      const res = await fetch(params ? url(params) : pollUrl, { cache: 'no-store' }).catch(() => null);
      busy = false;
      if (!res?.ok || stop) return;
      sentTyping.current = typingNow;
      const json = (await res.json()) as { status: string; otherReadAt: string | null; otherTyping: boolean; contactGuard?: boolean; messages: ChatMessage[] };
      merge(json.messages);
      setOtherReadAt(json.otherReadAt);
      setOtherTyping(json.otherTyping);
      setClosed(json.status !== 'open');
      if (json.contactGuard !== undefined) setContactGuard(json.contactGuard);
    };
    tickRef.current = tick;
    const h = setInterval(tick, POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => { stop = true; clearInterval(h); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', onVisible); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollUrl, merge]);

  // After a successful send: show the message immediately and clear the composer.
  useEffect(() => {
    if (!state?.sentAt) return;
    if (state.message) { stickToBottom.current = true; merge([state.message]); }
    setText('');
    setAttachment(null);
    lastKeystroke.current = 0;
    sentTyping.current = false; // the server cleared our heartbeat when the message was saved
    inputRef.current?.focus();
  }, [state?.sentAt, state?.message, merge]);

  // Follow new messages only when the reader is already at the bottom.
  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      stickToBottom.current = window.innerHeight + window.scrollY >= doc.scrollHeight - 160;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const newest = msgs.at(-1)?.id;
  useLayoutEffect(() => { if (stickToBottom.current) endRef.current?.scrollIntoView({ block: 'end' }); }, [newest, otherTyping]);

  const loadOlder = async () => {
    const first = msgs[0]?.id;
    if (!first) return;
    setLoadingOlder(true);
    const before = document.documentElement.scrollHeight;
    const res = await fetch(url(`before=${first}`), { cache: 'no-store' }).catch(() => null);
    setLoadingOlder(false);
    if (!res?.ok) return;
    const json = (await res.json()) as { hasOlder: boolean; messages: ChatMessage[] };
    stickToBottom.current = false;
    setMsgs((m) => { const seen = new Set(m.map((x) => x.id)); return [...json.messages.filter((x) => !seen.has(x.id)), ...m]; });
    setHasOlder(json.hasOlder);
    requestAnimationFrame(() => window.scrollBy(0, document.documentElement.scrollHeight - before));
  };

  const onType = (value: string) => {
    setText(value);
    const wasIdle = Date.now() - lastKeystroke.current >= TYPING_IDLE_MS;
    lastKeystroke.current = Date.now();
    if (wasIdle && value.trim()) void tickRef.current(); // tell the other side promptly
  };

  // Enter sends on devices with a keyboard; Shift+Enter (and Enter on touch screens) adds a new line.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    if (!window.matchMedia('(pointer: fine)').matches) return;
    e.preventDefault();
    if (text.trim() || attachment) formRef.current?.requestSubmit();
  };

  const sendQuick = (body: string) => {
    if (!formRef.current || !inputRef.current) return;
    inputRef.current.value = body;
    setText(body);
    formRef.current.requestSubmit();
  };

  const onVoice = async (blob: Blob, durationMs: number) => {
    setUploading(true); setUploadError(null);
    const r = await uploadAudio(blob, durationMs);
    setUploading(false);
    if ('id' in r) setAttachment({ kind: 'audio', id: r.id, preview: URL.createObjectURL(blob), durationMs });
    else setUploadError(t('voiceFailed'));
  };

  const dayFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone });
  const timeFmt = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
  const dayKey = (iso: string) => dayFmt.format(new Date(iso));
  const lastMine = [...msgs].reverse().find(isMine);
  const seen = !!(lastMine && otherReadAt && new Date(otherReadAt) >= new Date(lastMine.createdAt));
  const quick = role && !closed ? QUICK_REPLIES[role][phase] : [];
  const remaining = MESSAGE_MAX - text.length;
  const label = (m: ChatMessage) => {
    if (perspective === 'sender') return null;
    const name = names[m.senderId] ?? m.senderName ?? '—';
    if (m.fromStaff) return perspective === 'staff' && m.senderId === me ? null : t('staffName', { name });
    return perspective === 'staff' ? name : null;
  };

  return (
    <>
      {hasOlder ? (
        <div className="mt-6 flex justify-center">
          <button type="button" onClick={loadOlder} disabled={loadingOlder} className="inline-flex min-h-11 items-center rounded-md px-3 text-small underline disabled:opacity-60">
            {loadingOlder ? '…' : t('older')}
          </button>
        </div>
      ) : null}
      {msgs.length === 0 ? <p className="mt-8 text-center text-small text-ink-3">{emptyHint ?? t('startHint')}</p> : null}
      <ol className="mt-6 flex flex-col gap-1.5" aria-live="polite" aria-relevant="additions" data-testid="messages">
        {msgs.map((m, i) => {
          const mine = isMine(m);
          const prev = msgs[i - 1];
          const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt);
          const grouped = !newDay && prev?.senderId === m.senderId && new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() < 5 * 60_000;
          const who = label(m);
          return (
            <li key={m.id} className="flex flex-col">
              {newDay ? <p className="my-3 text-center text-micro text-ink-3" role="separator">{dayKey(m.createdAt)}</p> : null}
              <div className={`flex flex-col ${mine ? 'items-end' : 'items-start'} ${grouped ? '' : 'mt-2'}`}>
                {who && !grouped ? <span className="mb-0.5 text-micro text-ink-3">{who}</span> : null}
                <div className={`max-w-[85%] rounded-lg border px-3 py-2 ${mine ? 'border-accent bg-accent-soft' : 'border-line bg-surface'}`}>
                  <p className="sr-only">{m.senderId === me ? t('you') : who ?? names[m.senderId]}:</p>
                  {m.body ? <p className="whitespace-pre-line break-words text-body">{m.body}</p> : null}
                  {m.mediaId && m.mediaKind === 'audio' ? (
                    <span className="mt-1 flex items-center gap-2" data-testid="voice-note">
                      <audio controls preload="none" src={`/api/media/${m.mediaId}`} className="h-10 w-56 max-w-full" aria-label={t('voiceNoteLength', { length: formatDuration(m.durationMs ?? 0) })} />
                      <span className="text-micro tabular-nums text-ink-3">{formatDuration(m.durationMs ?? 0)}</span>
                    </span>
                  ) : m.mediaId ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <a href={`/api/media/${m.mediaId}`} target="_blank" rel="noopener"><img src={`/api/media/${m.mediaId}`} alt={t('photo')} loading="lazy" className="mt-1 max-h-60 rounded-md" /></a>
                  ) : m.mediaRemoved ? (
                    <p className="mt-1 text-small italic text-ink-3" data-testid="media-removed">{t(m.mediaKind === 'audio' ? 'voiceNoteRemoved' : 'photoRemoved')}</p>
                  ) : null}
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
      <p className="mt-2 flex min-h-6 items-center gap-2 text-small text-ink-3" aria-live="polite" data-testid="typing">
        {otherTyping && !closed ? (
          <>
            <span aria-hidden className="inline-flex gap-0.5">
              {[0, 1, 2].map((d) => <span key={d} className="size-1.5 animate-bounce rounded-full bg-ink-3" style={{ animationDelay: `${d * 150}ms` }} />)}
            </span>
            {t('typing', { name: otherName })}
          </>
        ) : null}
      </p>
      <div ref={endRef} />
      {closed ? <div className="mt-6"><Notice>{t('readOnly')}</Notice></div> : (
        <form ref={formRef} action={formAction} className="sticky bottom-0 mt-4 flex flex-col gap-2 border-t border-line bg-bg py-3">
          {state?.error && !state.sentAt ? <Notice tone="danger">{state.error}</Notice> : null}
          {contactGuard ? <p className="text-micro text-ink-3" data-testid="contact-guard">{t('contactGuardNote')}</p> : null}
          {uploadError ? <Notice tone="danger">{uploadError}</Notice> : null}
          {quick.length && !recording ? (
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="group" aria-label={t('quickReplies')}>
              {quick.map((k) => (
                <button key={k} type="button" onClick={() => sendQuick(t(`quick.${k}`))} className="min-h-9 shrink-0 rounded-full border border-line-strong bg-surface px-3 text-small hover:bg-sunken focus-visible:outline-2 focus-visible:outline-focus">
                  {t(`quick.${k}`)}
                </button>
              ))}
            </div>
          ) : null}
          {attachment ? (
            <div className="flex items-center gap-3" data-testid="attachment">
              {attachment.kind === 'photo' ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={attachment.preview} alt={t('photo')} className="size-14 rounded-md border border-line object-cover" />
              ) : (
                <span className="flex items-center gap-2">
                  <audio controls src={attachment.preview} className="h-10 w-52 max-w-full" aria-label={t('voiceNote')} />
                  <span className="text-micro tabular-nums text-ink-3">{formatDuration(attachment.durationMs)}</span>
                </span>
              )}
              <button type="button" onClick={() => setAttachment(null)} className="inline-flex min-h-11 items-center px-2 text-small underline">{t('removePhoto')}</button>
            </div>
          ) : null}
          <input type="hidden" name="mediaId" value={attachment?.id ?? ''} />
          {recording ? null : (
            <>
              <label htmlFor="body" className="sr-only">{t('placeholder')}</label>
              <Textarea
                ref={inputRef} id="body" name="body" maxLength={MESSAGE_MAX} placeholder={attachment?.kind === 'audio' ? t('captionOptional') : t('placeholder')} rows={2} className="min-h-14 resize-y"
                value={text} onChange={(e) => onType(e.target.value)} onKeyDown={onKeyDown} enterKeyHint="send"
              />
            </>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1">
              {recording ? null : (
                <label className="inline-flex min-h-11 cursor-pointer items-center rounded-md px-3 text-small underline focus-within:outline-2 focus-within:outline-focus">
                  {uploading ? '…' : attachment?.kind === 'photo' ? t('changePhoto') : t('attach')}
                  <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" disabled={uploading} onChange={async (e) => {
                    const f = e.target.files?.[0]; e.target.value = '';
                    if (!f) return;
                    setUploading(true); setUploadError(null);
                    const r = await uploadImage(f, 'message_photo');
                    setUploading(false);
                    if ('id' in r) setAttachment({ kind: 'photo', id: r.id, preview: URL.createObjectURL(f) }); else setUploadError(t('uploadFailed'));
                  }} />
                </label>
              )}
              {attachment ? null : <VoiceRecorder disabled={uploading} onRecording={setRecording} onRecorded={onVoice} onError={(k) => setUploadError(t(k))} />}
            </span>
            {recording ? null : (
              <span className="flex items-center gap-3">
                {remaining < 200 ? <span className="text-micro text-ink-3" aria-live="polite">{remaining}</span> : null}
                <SubmitButton disabled={uploading || (!text.trim() && !attachment)}>{t('send')}</SubmitButton>
              </span>
            )}
          </div>
        </form>
      )}
    </>
  );
}
