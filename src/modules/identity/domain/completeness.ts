/**
 * How complete a Runner's profile is (docs/architecture/30). Pure. Customers trust a Runner with a face,
 * a few words about them and the errands they like; areas decide which errands they're offered.
 * Areas are required to save, so only an untouched profile lacks them.
 */
export const PROFILE_ITEMS = ['photo', 'areas', 'bio', 'skills', 'emergency'] as const;
export type ProfileItem = (typeof PROFILE_ITEMS)[number];

export type ProfileFacts = {
  hasPhoto: boolean; bio: string | null; areaCount: number; skillCount: number;
  emergencyContactName: string | null; emergencyContactPhone: string | null;
};

/** A bio this short says nothing ("hi"). */
export const MIN_BIO_CHARS = 20;

export function profileCompleteness(f: ProfileFacts) {
  const done: Record<ProfileItem, boolean> = {
    photo: f.hasPhoto,
    areas: f.areaCount > 0,
    bio: (f.bio?.trim().length ?? 0) >= MIN_BIO_CHARS,
    skills: f.skillCount > 0,
    emergency: !!f.emergencyContactName?.trim() && !!f.emergencyContactPhone,
  };
  const items = PROFILE_ITEMS.map((key) => ({ key, done: done[key] }));
  const count = items.filter((i) => i.done).length;
  return { items, done: count, total: items.length, percent: Math.round((count / items.length) * 100), complete: count === items.length };
}
