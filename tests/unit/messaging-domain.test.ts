import { describe, expect, it } from 'vitest';
import { chatPhase, QUICK_REPLIES } from '@/modules/messaging/domain/quick-replies';
import en from '../../messages/en.json';

describe('chat quick replies', () => {
  it('a thread is "assigned" only with the Runner doing the errand', () => {
    expect(chatPhase('r1', 'r1')).toBe('assigned');
    expect(chatPhase('r1', 'r2')).toBe('question');
    expect(chatPhase('r1', null)).toBe('question');
  });
  it('every quick reply has English text', () => {
    const quick = (en.chat as { quick: Record<string, string> }).quick;
    for (const role of Object.values(QUICK_REPLIES)) for (const keys of Object.values(role)) for (const k of keys) expect(quick[k], k).toBeTruthy();
  });
});
