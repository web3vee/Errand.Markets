import { describe, expect, it } from 'vitest';
import { badges, distribution, watchReasons, type RunnerStats } from '@/modules/reputation/domain/reputation';

const s: RunnerStats = { completed: 0, shopping: 0, ratingCount: 0, ratingAvg: null, recentCount: 0, recentAvg: null, oneStars30d: 0, withdrawals30d: 0, accepted90d: 0, withdrawn90d: 0 };

describe('badges', () => {
  it('new Runners are marked new, and nothing else on thin data', () => {
    expect(badges(s)).toEqual(['new']);
    expect(badges({ ...s, completed: 2, ratingCount: 2, ratingAvg: 5 })).toEqual(['new']);
  });
  it('top rated needs 10 ratings at 4.8 or more', () => {
    expect(badges({ ...s, completed: 12, ratingCount: 10, ratingAvg: 4.8 })).toEqual(['top_rated']);
    expect(badges({ ...s, completed: 12, ratingCount: 9, ratingAvg: 5 })).toEqual([]);
    expect(badges({ ...s, completed: 12, ratingCount: 30, ratingAvg: 4.7 })).toEqual([]);
  });
  it('reliable: at most 5 % backed out of 10+ accepted in 90 days', () => {
    expect(badges({ ...s, completed: 20, accepted90d: 20, withdrawn90d: 1 })).toEqual(['reliable']);
    expect(badges({ ...s, completed: 20, accepted90d: 19, withdrawn90d: 1 })).toEqual([]);
  });
  it('experienced and shopping badges', () => {
    expect(badges({ ...s, completed: 50, shopping: 10 })).toEqual(['experienced', 'shopper']);
  });
});

describe('watchlist reasons', () => {
  it('nothing for a fine Runner or too few ratings', () => {
    expect(watchReasons({ ...s, recentCount: 10, recentAvg: 4.5 })).toEqual([]);
    expect(watchReasons({ ...s, recentCount: 4, recentAvg: 1 })).toEqual([]);
  });
  it('flags low recent ratings, repeated one-stars and backing out', () => {
    expect(watchReasons({ ...s, recentCount: 5, recentAvg: 3.4, oneStars30d: 2, withdrawals30d: 3 })).toEqual(['low_recent_rating', 'one_stars', 'withdrawals']);
    expect(watchReasons({ ...s, recentCount: 5, recentAvg: 3.5 })).toEqual([]);
  });
});

describe('distribution', () => {
  it('5 to 1 with shares', () => {
    expect(distribution({ 5: 3, 1: 1 })).toEqual([
      { stars: 5, count: 3, share: 0.75 }, { stars: 4, count: 0, share: 0 }, { stars: 3, count: 0, share: 0 }, { stars: 2, count: 0, share: 0 }, { stars: 1, count: 1, share: 0.25 },
    ]);
    expect(distribution({})[0]).toEqual({ stars: 5, count: 0, share: 0 });
  });
});
