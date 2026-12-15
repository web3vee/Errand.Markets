/**
 * Runner reputation (docs/architecture/24). Pure: badges a customer sees on a Runner's profile, and why
 * ops should look at a Runner. Only revealed ratings count (both sides rated, or the window closed).
 */
export type RunnerStats = {
  completed: number; shopping: number;
  ratingCount: number; ratingAvg: number | null;
  /** The last 10 revealed ratings. */ recentCount: number; recentAvg: number | null;
  oneStars30d: number; withdrawals30d: number;
  accepted90d: number; withdrawn90d: number;
};

export const BADGES = ['new', 'top_rated', 'reliable', 'experienced', 'shopper'] as const;
export type Badge = (typeof BADGES)[number];
export const BADGE_RULES = {
  newBelow: 3, topRatedMin: 10, topRatedAvg: 4.8, reliableMinAccepted: 10, reliableMaxWithdrawn: 0.05, experiencedMin: 50, shopperMin: 10,
} as const;

export function badges(s: RunnerStats): Badge[] {
  const r = BADGE_RULES;
  const out: Badge[] = [];
  if (s.completed < r.newBelow) out.push('new');
  if (s.ratingCount >= r.topRatedMin && (s.ratingAvg ?? 0) >= r.topRatedAvg) out.push('top_rated');
  if (s.accepted90d >= r.reliableMinAccepted && s.withdrawn90d / s.accepted90d <= r.reliableMaxWithdrawn) out.push('reliable');
  if (s.completed >= r.experiencedMin) out.push('experienced');
  if (s.shopping >= r.shopperMin) out.push('shopper');
  return out;
}

export const WATCH_RULES = { recentMin: 5, recentAvgBelow: 3.5, oneStars30d: 2, withdrawals30d: 3 } as const;
export type WatchReason = 'low_recent_rating' | 'one_stars' | 'withdrawals';

/** Why ops should look at this Runner (empty: nothing to see). Not shown to the Runner or customers. */
export function watchReasons(s: RunnerStats): WatchReason[] {
  const w = WATCH_RULES;
  const out: WatchReason[] = [];
  if (s.recentCount >= w.recentMin && (s.recentAvg ?? 5) < w.recentAvgBelow) out.push('low_recent_rating');
  if (s.oneStars30d >= w.oneStars30d) out.push('one_stars');
  if (s.withdrawals30d >= w.withdrawals30d) out.push('withdrawals');
  return out;
}

/** Share of each star value, 5 → 1, for the profile's bars. */
export function distribution(counts: Partial<Record<1 | 2 | 3 | 4 | 5, number>>) {
  const total = [1, 2, 3, 4, 5].reduce((s, k) => s + (counts[k as 1] ?? 0), 0);
  return ([5, 4, 3, 2, 1] as const).map((stars) => ({ stars, count: counts[stars] ?? 0, share: total ? (counts[stars] ?? 0) / total : 0 }));
}
