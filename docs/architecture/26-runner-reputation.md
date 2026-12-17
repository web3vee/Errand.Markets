# 28 — Runner reputation and profiles

Customers can see who is doing their errand: rating, how many errands they've finished, how long they've
been a Runner, a few badges, and what other customers said. Ops get a list of Runners who need a look.

## Profile

`/{locale}/{market}/runners/{id}`, linked from the errand page ("See profile", once a Runner has accepted)
and from "Your Runners". It shows:

- photo, name, vehicle, areas, bio and the kinds of errand they like doing (from the Runner's own profile, docs/architecture/30);
- average rating and count, and how ratings spread from 5 to 1 star;
- errands done (confirmed or paid out) and "Runner since" (when they were approved);
- badges (below);
- the 5 newest comments from customers, with stars and date, **never who wrote them**.

Only **revealed** customer ratings count: both sides rated, or the rating window closed (as everywhere
else). Ratings Runners give customers are not shown here.

**Who can open it** (Q53): a customer who has had an errand with the Runner (from acceptance on), the
Runner, and ops or support staff. Anyone else gets "not found". Profiles aren't public or searchable,
so a Runner's name and areas never reach someone they haven't worked for.

The Runner sees their own profile from Runner profile ("See your profile as customers see it").

## Badges

| Badge | When |
|---|---|
| New Runner | fewer than 3 errands done |
| Top rated | 10 or more ratings, average 4.8 or more |
| Reliable | 10 or more errands accepted in 90 days, backed out of at most 5 % |
| 50+ errands | 50 or more errands done |
| Shopping pro | 10 or more shopping errands done |

Badges also show on "Your Runners".

## Watchlist (ops)

`/admin/watchlist`, for ops within their markets. A Runner is listed when:

- their last 10 revealed ratings (at least 5) average under 3.5;
- they got 2 or more one-star ratings in 30 days; or
- they backed out of 3 or more errands in 30 days.

Each row shows why, the numbers, strikes (Q6) and links to the admin Runner page and their profile.
**Nothing happens automatically** (Q54): ops contact the Runner or suspend them from the admin page.
The Runner is never told they're on the list.

Rules live in `src/modules/reputation/domain/reputation.ts` (`BADGE_RULES`, `WATCH_RULES`).
