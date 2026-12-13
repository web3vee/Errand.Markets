# 17 — Rehire this Runner

With first-to-accept pricing a customer could never get the same good Runner twice. Now they can
**save** a Runner after an errand and **offer them the next one first**, for a few minutes, before it
opens to everyone.

## The flow

1. **Save.** On a finished errand (status `confirmed` or `paid_out`) the customer sees "Happy with Rita?
   Save Rita". Saved Runners are listed at `/[market]/account/runners` ("Your Runners") with how many
   errands they did together, their rating, and whether they're taking errands now.
2. **Offer first.** Posting an errand, a customer with saved Runners picks "Offer it first to" (or
   "All Runners straight away"). "Post an errand for Rita" opens the form with her chosen.
3. **The head start: 10 minutes from publishing (Q34).** Only that Runner sees the errand (marked
   "Asked for you", even outside their usual areas) and only they can accept it. They're told by push
   and SMS (`rehire_offer`). Everyone else's accept is refused (`reserved`).
4. **It ends** when the Runner accepts; when they press "I can't take it" (`offer_passed`); when the
   customer presses "Open to everyone now" (`offer_opened`); or when the time runs out (`offer_lapsed`).
   The customer is told unless it was their own choice (`rehire_opened`), then the usual "new errand
   near you" fan-out goes to every other Runner.

An errand held for review (prohibited items) gets its head start when it's cleared, not while held.

## Data

- `favourite_runners (customer_id, runner_id, market_id, created_at)`. The list is private: RLS lets
  only the customer read it, and the Runner is never told they were saved. Clients can't write; the
  server does, and a trigger allows a row only for a Runner who **completed an errand for that
  customer**, in the same market, at most 50 per customer (Q35). Rows can be deleted, not changed.
- `errands.reserved_for`, `reserved_until`, `reservation_ended_at`. Who it's offered to is fixed when
  the errand is created, must be a saved Runner then (trigger), and can't be changed afterwards.
  `reserved_until` is set at publishing. A hold is on while the errand is `open`, `reserved_until` is
  in the future and `reservation_ended_at` is null (`reservationActive` in
  `src/modules/rehire/domain/rehire.ts`).

## Enforcement

- **Browse** (`browseOpenErrands`): an errand held for someone else is filtered out; one held for this
  Runner is included even outside their areas and sorted first. The card gains `offeredToMe` and
  `offeredUntil`, and nothing about the customer (Q36).
- **Accept** (`acceptErrand` → `checkAccept`): `reserved` while held for someone else. The saved Runner
  accepting ends the hold; the `runner_accepted` event records `rehired: true`.
- **Offering** (`createErrand`): the Runner must be saved, verified, active, with a Runner role, and
  neither has blocked the other (`saved_runner_unavailable`).
- **Time.** Visibility and accepting compare against the clock, so the errand opens to all the moment
  the time is up. The sweep (`lapsedOffers`, every 5 minutes) records the end and sends the
  notifications, so they can arrive up to 5 minutes late.

## Privacy

Account export includes the Runners a person saved. Deleting an account removes their own list and
their place on other customers' lists.

## Files

- `src/modules/rehire/domain/rehire.ts` (pure), `src/modules/rehire/service.ts`
- `db/schema/rehire.ts`, `db/migrations/0028_rehire.sql`, `0029_rehire_security.sql`
- Customer: `errands/[id]/rehire-panel.tsx`, `rehire-actions.ts`; `account/runners/`; the post form.
  Runner: `runner/errands` (badge), `runner/errands/[id]` (banner, "I can't take it").
- `src/server/workflows.ts`: `fanOutPublished` (only the saved Runner while held), `onOfferEnded`, the sweep.
- Tests: `tests/unit/rehire-domain.test.ts`, `tests/integration/rehire.test.ts` (every market), `tests/e2e/rehire.spec.ts`.

## Not built yet

- Offering to several saved Runners at once, or one after another.
- Letting a Runner see who saved them, or a "regulars" view for Runners.
- A rehire rate on the health dashboard (16): `runner_accepted` events with `rehired: true` already record it.
