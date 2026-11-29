'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { AUDIO_POLICY } from '@/modules/media/domain/audio';

/** Containers the server accepts, in order of preference (Safari/iOS records MP4). */
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

function pickMime(): string | null {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null;
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
}

export async function uploadAudio(blob: Blob, durationMs: number): Promise<{ id: string } | { error: string }> {
  const body = new FormData();
  body.set('file', blob, 'voice');
  body.set('kind', 'message_audio');
  body.set('durationMs', String(Math.round(durationMs)));
  const res = await fetch('/api/media', { method: 'POST', body }).catch(() => null);
  const json = (await res?.json().catch(() => ({}))) as { id?: string; error?: string } | undefined;
  return res?.ok && json?.id ? { id: json.id } : { error: json?.error ?? 'upload_failed' };
}

/**
 * Hold-free voice notes: tap to record, tap Stop to finish (or Cancel), capped at 2 minutes.
 * Hidden when the browser can't record. The microphone is released as soon as recording ends.
 */
export function VoiceRecorder({ disabled, onRecorded, onRecording, onError }: {
  disabled?: boolean; onRecorded: (blob: Blob, durationMs: number) => void; onRecording: (on: boolean) => void;
  onError: (key: 'micDenied' | 'voiceFailed' | 'voiceTooShort') => void;
}) {
  const t = useTranslations('chat');
  const [supported, setSupported] = useState(false);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const started = useRef(0);
  const cancelled = useRef(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { setSupported(pickMime() !== null); }, []);
  useEffect(() => () => {
    cancelled.current = true;
    if (rec.current?.state === 'recording') rec.current.stop();
    if (timer.current) clearInterval(timer.current);
  }, []);

  const finish = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    setElapsed(null);
    onRecording(false);
  };

  const start = async () => {
    const mime = pickMime();
    if (mime === null) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      onError('micDenied');
      return;
    }
    const r = mime ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32_000 }) : new MediaRecorder(stream);
    chunks.current = [];
    cancelled.current = false;
    r.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
    r.onstop = () => {
      stream.getTracks().forEach((tr) => tr.stop());
      const durationMs = Math.min(Date.now() - started.current, AUDIO_POLICY.maxDurationMs);
      finish();
      if (cancelled.current) return;
      if (durationMs < AUDIO_POLICY.minDurationMs) { onError('voiceTooShort'); return; }
      const blob = new Blob(chunks.current, { type: r.mimeType || mime || 'audio/webm' });
      if (!blob.size || blob.size > AUDIO_POLICY.maxBytes) { onError('voiceFailed'); return; }
      onRecorded(blob, durationMs);
    };
    r.onerror = () => { cancelled.current = true; stream.getTracks().forEach((tr) => tr.stop()); finish(); onError('voiceFailed'); };
    rec.current = r;
    started.current = Date.now();
    r.start(1000);
    setElapsed(0);
    onRecording(true);
    timer.current = setInterval(() => {
      const ms = Date.now() - started.current;
      setElapsed(ms);
      if (ms >= AUDIO_POLICY.maxDurationMs && r.state === 'recording') r.stop();
    }, 250);
  };

  const stop = (cancel: boolean) => {
    cancelled.current = cancel;
    if (rec.current?.state === 'recording') rec.current.stop();
  };

  if (!supported) return null;
  if (elapsed === null) {
    return (
      <button type="button" onClick={start} disabled={disabled} className="inline-flex min-h-11 items-center rounded-md px-3 text-small underline disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-focus">
        {t('recordVoice')}
      </button>
    );
  }
  const s = Math.floor(elapsed / 1000);
  const left = Math.max(0, Math.ceil((AUDIO_POLICY.maxDurationMs - elapsed) / 1000));
  return (
    <span className="flex flex-wrap items-center gap-3" role="group" aria-label={t('recording')} data-testid="recorder">
      <span className="inline-flex items-center gap-2 text-small" aria-live="off">
        <span aria-hidden className="size-2.5 animate-pulse rounded-full bg-danger" />
        <span className="tabular-nums">{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</span>
        {left <= 15 ? <span className="text-micro text-ink-3">{t('secondsLeft', { count: left })}</span> : null}
      </span>
      <button type="button" onClick={() => stop(false)} className="inline-flex min-h-11 items-center rounded-md bg-accent px-4 text-small font-medium text-accent-ink focus-visible:outline-2 focus-visible:outline-focus">{t('stopRecording')}</button>
      <button type="button" onClick={() => stop(true)} className="inline-flex min-h-11 items-center px-2 text-small underline">{t('cancel')}</button>
    </span>
  );
}
