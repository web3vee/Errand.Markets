'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { previewText } from '@/modules/messaging/service';
import { assignSupportThread, sendSupportMessage, setSupportStatus, SupportError } from '@/modules/messaging/support';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { defaultDb, requireAdmin } from '@/server/context';
import { onSupportMessage } from '@/server/workflows';
import type { SendState } from '@/ui/chat/types';
import { reportError } from '@/server/observability';

const UUID = /^[0-9a-f-]{36}$/;

/** Staff reply. The service checks the admin's `support` scope covers the thread's market. */
export async function staffReplyAction(locale: string, threadId: string, _prev: SendState, form: FormData): Promise<SendState> {
  const { account, scope } = await requireAdmin('support');
  const t = await getTranslations({ locale });
  const limit = await hitRateLimit(defaultDb(), `msg:${account.id}`, 60, 60);
  if (!limit.allowed) return { error: t('chat.errors.rate_limited') };
  const body = String(form.get('body') ?? '');
  const mediaId = String(form.get('mediaId') ?? '') || null;
  if (!UUID.test(threadId) || (mediaId && !UUID.test(mediaId))) return { error: t('common.error') };
  try {
    const r = await sendSupportMessage(defaultDb(), account.id, threadId, body, mediaId, scope);
    await onSupportMessage({
      threadId, marketId: r.thread.marketId, userId: r.thread.userId, assignedTo: r.thread.assignedTo, fromStaff: true, senderName: account.displayName ?? '',
      preview: previewText(body) || (r.message.mediaKind === 'audio' ? t('chat.voiceNote') : t('chat.photo')), isNew: false,
    }).catch((e) => reportError('support.notify_failed', e, { threadId }));
    return { sentAt: Date.now(), message: { ...r.message, senderName: account.displayName ?? '', createdAt: r.message.createdAt.toISOString() } };
  } catch (e) {
    if (e instanceof SupportError) return { error: t(`support.errors.${e.code}`) };
    throw e;
  }
}

export async function supportStatusAction(locale: string, threadId: string, status: 'open' | 'resolved') {
  const { account, scope } = await requireAdmin('support');
  if (UUID.test(threadId)) await setSupportStatus(defaultDb(), account.id, scope, threadId, status).catch((e) => { if (!(e instanceof SupportError)) throw e; });
  redirect(`/${locale}/admin/support/${threadId}`);
}

export async function supportAssignAction(locale: string, threadId: string, toMe: boolean) {
  const { account, scope } = await requireAdmin('support');
  if (UUID.test(threadId)) await assignSupportThread(defaultDb(), scope, threadId, toMe ? account.id : null).catch((e) => { if (!(e instanceof SupportError)) throw e; });
  redirect(`/${locale}/admin/support/${threadId}`);
}
