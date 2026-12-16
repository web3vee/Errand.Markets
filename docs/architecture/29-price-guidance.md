# 29 — Price guidance

Customers set their own price, with no minimum, and the first Runner to accept takes the errand. A
price that's too low means nobody takes the errand and it expires. Customers leave, and Runners see
errands not worth taking. Price guidance tells a customer what errands like theirs usually pay when
they post. If nobody takes theirs, it tells them what to raise the price to. It never blocks a price.

## What the customer sees

1. **When posting.** Once they've chosen a kind of errand, under the price field: "What errands like
   this pay: usually ₦2,400 – ₦3,400", where that range comes from, and a **Use ₦2,900** button that
   fills in the typical price. It updates as they change the kind of errand, the areas or the pins.
2. **A warning, not a block.** If the price is below the range: "Errands priced below ₦2,400 are often
   not taken in time. You can still post it." In range: "That's in the usual range." Above it:
   "Runners should be quick to take it."
3. **The nudge.** If nobody has taken the errand **2 hours** after it was published, or halfway to its
   expiry if that's sooner (Q59), the customer is told once (`price_nudge`, push and in-app): "Nobody
   has taken “{title}” yet. Errands like it usually go for about ₦2,900." On the errand page a panel
   offers **Raise to ₦2,900** (one tap, then the usual "new price" flow) or "Choose another price".
4. On an open errand's page, under the price: "Errands like this usually pay ₦2,400 – ₦3,400" (the
   range shown when it was posted).

Runners never see any of this.

## Where the range comes from

The prices Runners **first accepted** (the `runner_accepted` event's price) for errands **published in
the last 90 days**, grouped by kind of errand. The first group with at least **20** errands (Q58) is used:

| Source | Errands like this one: same kind of errand and… |
|---|---|
| `area` | same first-stop area and same distance band |
| `distance` | same distance band, any area |
| `category` | any area, any distance |
| `starting` | too few of any of those: the **starting range** ops set for the kind of errand |

No group with enough errands and no starting range means no guidance for that kind of errand.

- **Distance bands**: the straight-line distance from the first stop to the drop-off: under 3 km,
  3–10 km, 10 km and over. An errand with one stop is in the first band. Pins that weren't dropped
  count as the area's centre, both in the form and in the data.
- **The range** is the middle half of those prices: from the 25th percentile to the 75th. The
  **typical** price is the median. The bottom is rounded down and the top up, to two significant
  figures of the whole currency unit (₦2,437 → ₦2,400; EC$25.50 → EC$25), never to zero. The typical
  price is rounded to the nearest such amount and kept inside the range.
- **Starting range**: ops' bottom and top. The typical price is the midpoint, rounded.
- **The nudge suggests** the typical price if the errand is below it, otherwise the top of the range.
  An errand already at the top or above isn't nudged.

The rules are pure and shared by the post form (browser), publishing and the sweep:
`src/modules/pricing/domain/guide.ts`. The form gets the grouped percentiles for the whole market (a
few rows per kind of errand) and picks one locally, so changing a field doesn't call the server.

## When no nudge is sent

- More than one nudge per errand. The database refuses a second one.
- An errand that had no range when it was published, or a market where guidance is now off.
- Less than 15 minutes before the errand expires.
- While a saved Runner's head start is running (17).
- An errand reopened after the customer paid, because its price is locked (Q6).
- An errand already at or above the top of today's range.

Raising the price still follows every rule of editing a price: only while nobody has accepted, and
within a team's limits (18). If the raise fails, the errand page says so and shows where it stands.

## Ops controls (`/admin/pricing`, ops, per market)

- **Turn guidance on or off** for the market. Off means no ranges in the form, none recorded, and no
  nudges. A market with no setting is on.
- **Per kind of errand**: how many errands were taken in the last 90 days, the market-wide range
  customers see and whether it comes from data or the starting range, and the **starting range** to set
  or remove.
- Every change is written to `admin_audit_log` (`price_guide.start_set`, `.start_cleared`,
  `.enabled`, `.disabled`).

No starting ranges are set yet (Q60). Until they are, or until a kind of errand has 20 taken errands,
customers see no guidance for it.

## Measuring it (`/admin/health`, 16)

A "Price guidance" section for errands published in the period that had a range:

- **Taken, priced in range or above** and **Taken, priced below range**. The price is the errand's price
  now, so a price a Runner took, compared with the range recorded when it was published. If errands in
  range aren't taken more often than those below it, the guidance isn't helping.
- **Told to raise the price**, and how many of those raised it (after the nudge, or with the one-tap
  button).
- **Taken after being told**.

## Data

- `price_guide_starts (market_id, category_id, low_minor, high_minor, updated_by, updated_at)`, primary
  key (market, kind of errand). There is no history, so the audit log records each change.
- `price_guide_settings (market_id, enabled, updated_by, updated_at)`.
- `errands.guide_low_minor`, `guide_high_minor`, `guide_source`: the range recorded when the errand was
  published (all null when there was none). The `published` event's data repeats them.
- `errands.price_nudged_at`, `price_nudge_minor`: the one nudge and the price it suggested.
- `price_changed` events from the one-tap raise carry `via: "price_nudge"`.

## Security

- **Clients have no access** to `price_guide_starts` or `price_guide_settings` (RLS on, no grants). The
  server reads them for the form and the sweep, and writes them for ops admins after checking their
  market scope.
- A starting range must be for one of the market's own kinds of errand, with bottom > 0 and top ≥ bottom
  (trigger and check).
- `errands`: the range is all set or all null, with a known source. It can only be written in the
  update that publishes the errand (`draft` → `open`) and never changes after that. A nudge is written
  once (trigger `app.enforce_errand_guide`).
- The one-tap raise reads the suggested price from the errand on the server, not from the form.
- Only prices are aggregated. No person is named, and Runners see nothing of it.

## Files

- `src/modules/pricing/domain/guide.ts` (pure), `src/modules/pricing/guide.ts` (stats, publishing,
  nudges, ops)
- `db/schema/pricing.ts`, `db/migrations/0052_price_guidance.sql`, `0053_price_guidance_security.sql`
- Customer: `src/ui/pricing/price-guide.tsx` in the post form; `errands/[id]/nudge-panel.tsx`,
  `raiseToSuggestedAction`
- Ops: `src/app/[locale]/admin/pricing/page.tsx`; the health page's "Price guidance" section
- `src/server/workflows.ts`: `runPriceNudges` in the 5-minute sweep
- Tests: `tests/unit/price-guide.test.ts`, `tests/integration/price-guide.test.ts` (every market),
  `tests/e2e/price-guide.spec.ts`

## Not built yet

- Guidance for **item costs** (the shopping estimate). This only covers the errand price.
- **Time of day and urgency**. Errands wanted "by 6pm" or late at night may need more.
- Showing **Runners** that an errand is priced below usual.
- A second nudge, or nudging by SMS.
- Weighting recent errands more, or leaving out errands that were cancelled after acceptance.
