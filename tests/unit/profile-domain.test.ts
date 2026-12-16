import { describe, expect, it } from 'vitest';
import { profileCompleteness } from '@/modules/identity/domain/completeness';
import { initials } from '@/lib/initials';

const empty = { hasPhoto: false, bio: null, areaCount: 0, skillCount: 0, emergencyContactName: null, emergencyContactPhone: null };

describe('profileCompleteness', () => {
  it('counts each item once, in a fixed order', () => {
    const c = profileCompleteness(empty);
    expect(c).toMatchObject({ done: 0, total: 5, percent: 0, complete: false });
    expect(c.items.map((i) => i.key)).toEqual(['photo', 'areas', 'bio', 'skills', 'emergency']);
  });

  it('needs a bio that says something, and both halves of the emergency contact', () => {
    expect(profileCompleteness({ ...empty, bio: '  hi  ' }).items.find((i) => i.key === 'bio')!.done).toBe(false);
    expect(profileCompleteness({ ...empty, bio: 'Lived in Wuse for ten years.' }).items.find((i) => i.key === 'bio')!.done).toBe(true);
    expect(profileCompleteness({ ...empty, emergencyContactName: 'Mum' }).items.find((i) => i.key === 'emergency')!.done).toBe(false);
    expect(profileCompleteness({ ...empty, emergencyContactName: 'Mum', emergencyContactPhone: '+2348031234567' }).items.find((i) => i.key === 'emergency')!.done).toBe(true);
  });

  it('is complete with everything filled in', () => {
    const c = profileCompleteness({ hasPhoto: true, bio: 'Lived in Wuse for ten years.', areaCount: 2, skillCount: 1, emergencyContactName: 'Mum', emergencyContactPhone: '+2348031234567' });
    expect(c).toMatchObject({ done: 5, percent: 100, complete: true });
  });
});

describe('initials', () => {
  it.each([['Ada Okafor', 'AO'], ['ada', 'A'], ['  Rita  Bello  Musa ', 'RM'], ['', ''], [null, ''], ['émile zola', 'ÉZ'], ['محمد علي', 'مع']])('%s → %s', (n, out) =>
    expect(initials(n)).toBe(out));
});
