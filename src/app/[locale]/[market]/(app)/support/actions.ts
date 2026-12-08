'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { previewText } from '@/modules/messaging/service';
import { openSupportThread, sendSupportMessage, SUPPORT_TOPICS, SupportError, type SupportTopic } from '@/modules/messaging/support';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { defaultDb, requireAccount } from '@/server/context';
import { onSupportMessage } from '@/server/workflows';
import type { SendState } from '@/ui/chat/types';
import { reportError } from '@/server/observability';

const UUID = /^[0-9a-f-]{36}$/;
export type OpenState = { error?: string } | null;

const mediaPreview = (body: string, kind: 'photo' | 'audio' | null, t: (k: string) => string) => previewText(body) || (kind === 'audio' ? t('chat.voiceNote') : t('chat.photo'));
const logNotifyError = (threadId: string) => (e: unknown) => reportError('support.notify_failed', e, { threadId });

/** A user starts a conversation with support. */
export async function openSupportAction(locale: string, marketSlug: string, _prev: OpenState, form: FormData): Promise<OpenState> {
  const { account } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/support`);
  const t = await getTranslations({ locale });
  const limit = await hitRateLimit(defaultDb(), `support-open:${account.id}`, 5, 3600);
  if (!limit.allowed) return { error: t('support.errors.rate_limited') };
  const topic = String(form.get('topic') ?? '') as SupportTopic;
  const errandId = String(form.get('errandId') ?? '') || null;
  const body = String(form.get('body') ?? '');
  if (!SUPPORT_TOPICS.includes(topic) || (errandId && !UUID.test(errandId))) return { error: t('common.error') };
  let threadId: string;
  try {
    const r = await openSupportThread(defaultDb(), { id: account.id, marketId: account.marketId }, { topic, errandId, body, mediaId: null });
    threadId = r.threadId;
    await onSupportMessage({ threadId, marketId: r.marketId, userId: account.id, assignedTo: null, fromStaff: false, senderName: account.displayName ?? '', preview: previewText(body), isNew: true })
      .catch(logNotifyError(threadId));
  } catch (e) {
    if (e instanceof SupportError) return { error: t(`support.errors.${e.code}`) };
    throw e;
  }
  redirect(`/${locale}/${marketSlug}/support/${threadId}`);
}

/** The thread's user replies (reopens it if it was resolved). */
export async function sendSupportAction(locale: string, marketSlug: string, threadId: string, _prev: SendState, form: FormData): Promise<SendState> {
  const { account } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/support/${threadId}`);
  const t = await getTranslations({ locale });
  const limit = await hitRateLimit(defaultDb(), `msg:${account.id}`, 30, 60);
  if (!limit.allowed) return { error: t('chat.errors.rate_limited') };
  const body = String(form.get('body') ?? '');
  const mediaId = String(form.get('mediaId') ?? '') || null;
  if (mediaId && !UUID.test(mediaId)) return { error: t('common.error') };
  try {
    const r = await sendSupportMessage(defaultDb(), account.id, threadId, body, mediaId, null);
    await onSupportMessage({ threadId, marketId: r.thread.marketId, userId: r.thread.userId, assignedTo: r.thread.assignedTo, fromStaff: false, senderName: account.displayName ?? '', preview: mediaPreview(body, r.message.mediaKind, t as never), isNew: false })
      .catch(logNotifyError(threadId));
    return { sentAt: Date.now(), message: { ...r.message, senderName: account.displayName ?? '', createdAt: r.message.createdAt.toISOString() } };
  } catch (e) {
    if (e instanceof SupportError) return { error: t(`support.errors.${e.code}`) };
    throw e;
  }
}
