import { describe, expect, it } from 'vitest';
import { rateErrand, withdrawByRunner } from '@/modules/errands/fulfilment';
import { runnerBadges, runnerProfile, watchlist } from '@/modules/reputation/service';
import { acceptedErrand, approvedRunner, confirmedErrand } from './errand-helpers';
import { db, makeUser, market } from './helpers';

describe('Runner profiles', () => {
  it('show revealed ratings, comments without names, and finished errands — to customers they worked for only', async () => {
    const r = await approvedRunner('Rita Runner');
    const c = await makeUser('NG', 'Cora');
    const stranger = await makeUser('NG', 'Sam');
    const e = await confirmedErrand(c.id, r.id);
    await rateErrand(db(), c.id, e, { stars: 5, comment: 'Fast and friendly' });
    // Not revealed until the Runner rates too (or the window closes).
    expect((await runnerProfile(db(), { viewerId: c.id, runnerId: r.id, staff: false }))!.stats.ratingCount).toBe(0);
    await rateErrand(db(), r.id, e, { stars: 5, comment: null });
    const p = await runnerProfile(db(), { viewerId: c.id, runnerId: r.id, staff: false });
    expect(p).toMatchObject({ name: 'Rita Runner', vehicle: 'motorbike', bio: 'Quick and careful.', badges: ['new'] });
    expect(p!.stats).toMatchObject({ completed: 1, ratingCount: 1, ratingAvg: 5 });
    expect(p!.comments).toEqual([{ stars: 5, comment: 'Fast and friendly', at: expect.any(Date) }]);
    expect(p!.distribution[0]).toEqual({ stars: 5, count: 1, share: 1 });
    expect(p!.areas.map((a) => a.slug)).toEqual(['wuse-2']);
    expect(await runnerProfile(db(), { viewerId: stranger.id, runnerId: r.id, staff: false })).toBeNull();
    expect(await runnerProfile(db(), { viewerId: stranger.id, runnerId: r.id, staff: true })).not.toBeNull();
    expect(await runnerProfile(db(), { viewerId: r.id, runnerId: r.id, staff: false })).not.toBeNull();
    // A customer who isn't a Runner has no profile.
    expect(await runnerProfile(db(), { viewerId: c.id, runnerId: c.id, staff: true })).toBeNull();
    expect((await runnerBadges(db(), [r.id])).get(r.id)).toEqual(['new']);
  });

  it('a customer can see the Runner holding their errand before it is done', async () => {
    const r = await approvedRunner();
    const c = await makeUser('NG', 'Cora');
    await acceptedErrand(c.id, r.id);
    expect(await runnerProfile(db(), { viewerId: c.id, runnerId: r.id, staff: false })).not.toBeNull();
  });
});

describe('ops watchlist', () => {
  it('lists Runners with low recent ratings, repeated one-stars and back-outs, within the admin’s markets', async () => {
    const m = await market('NG');
    const bad = await approvedRunner('Bad Runner');
    for (let i = 0; i < 5; i++) {
      const c = await makeUser('NG', `C${i}`);
      const e = await confirmedErrand(c.id, bad.id);
      await rateErrand(db(), c.id, e, { stars: i < 2 ? 1 : 3, comment: null });
      await rateErrand(db(), bad.id, e, { stars: 5, comment: null });
    }
    const flaky = await approvedRunner('Flaky Runner');
    for (let i = 0; i < 3; i++) {
      const c = await makeUser('NG', `W${i}`);
      const e = await acceptedErrand(c.id, flaky.id);
      await withdrawByRunner(db(), flaky.id, e);
    }
    const good = await approvedRunner('Good Runner');
    const c = await makeUser('NG', 'G');
    const e = await confirmedErrand(c.id, good.id);
    await rateErrand(db(), c.id, e, { stars: 2, comment: null });

    const rows = await watchlist(db(), [m.id]);
    expect(rows.find((x) => x.id === bad.id)?.reasons).toEqual(['low_recent_rating', 'one_stars']);
    expect(rows.find((x) => x.id === flaky.id)?.reasons).toEqual(['withdrawals']);
    expect(rows.find((x) => x.id === good.id)).toBeUndefined();
    expect((await watchlist(db(), [])).length).toBe(0);
  });
});
