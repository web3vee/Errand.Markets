# 26 — Priority errands

A customer can mark an errand **Urgent** when they post it. Runners see urgent errands first, and the
customer pays a priority fee on top of their price, all of which goes to the Runner.

## The fee

- `market_fee_schedules.priority_fee_bps`: the fee as basis points of the errand price. NULL means the
  market doesn't offer priority, and the post form hides the option. A check keeps it between 1 and
  10,000.
- Seeded at **20%** in every market (Q56), and set on the current schedules by migration 0046.
- The fee is worked out in the quote (`pricing/domain/quote.ts`) as its own `priority_fee` line, paid by
  the customer to the Runner, taxed like the errand price. The service fee is still a percentage of the
  price alone, not of the priority fee.
- Like every fee, it comes from the schedule frozen when the errand is published, so a later change
  doesn't affect errands already posted.
- The ledger needs nothing new: the Runner's earnings in the frozen quote include the fee, so
  release pays it to `runner_payable` with the price.

For a ₦100 errand: ₦100 price + ₦20 priority fee + ₦5 service fee = ₦125 paid; the Runner earns ₦120.

## Posting

- `errands.priority` is `standard` or `priority` (a database check). It's set when the errand is created
  and doesn't change.
- `createErrand` refuses `priority_unavailable` if the market has no priority fee. Publishing a priority
  draft refuses the same way if the market has stopped offering it since (a draft cleared by review stays
  a draft).
- Scheduled errands (19) keep the choice in their template; a run skipped because priority is no longer
  offered says so.
- Business budgets (18) count the price and items, as before: like the service fee, the priority fee
  isn't counted.

## What people see

- **Post form:** an "Urgent" option with the fee rate, and an "Urgent fee" line in the price summary.
- **Customer's errand page:** an "Urgent" badge and the fee in the breakdown and total.
- **Runners' list:** on the first page, an "Urgent errands" section above the rest, newest first. Each
  shows what the Runner earns including the fee ("includes ₦500 urgent fee"). The main list pages
  through standard errands only, so paging never repeats or skips one. Errands offered first to a saved
  Runner (17) still come first in either list.
- **Runner's errand page:** an "Urgent" badge, and "You earn" includes the fee.
- **Receipt:** an "Urgent fee" line between the price and the service fee.

## Tests

- `tests/unit/priority-quote.test.ts`: quote lines, rounding, schedules without the fee, release legs.
- `tests/integration/priority.test.ts`: payment and Runner payable, the receipt, browse ordering and
  filters, a market without priority, database checks.
- `tests/e2e/priority.spec.ts`: post urgent, see the totals, the Runner's list and earnings.
