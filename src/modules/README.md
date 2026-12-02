# Modules (as built)

Business logic, one folder per feature. `docs/architecture/01-stack-and-structure.md` §2 is the original plan; this is what exists.

| Module | Owns | Plan name(s) |
|---|---|---|
| `markets` | Market config (`MarketRecord`), routing data, market resolution | markets |
| `identity` | Users, roles, admin scopes, Runner profiles and service areas | identity |
| `kyc` | Runner verification, admin review | kyc |
| `errands` | Errand lifecycle: posting, screening, matching (first accept wins), fulfilment, disputes, ratings, **the state machine** | errands, offers, places, disputes, ratings |
| `pricing` | Quotes: fees, tax step, rounding (pure) | pricing |
| `payments` | Checkout, escrow ledger, refunds, top-ups, payouts, reconciliation, chargebacks | payments, ledger, payouts |
| `messaging` | Errand chat, contact-detail guard, support chat, blocks/reports | messaging |
| `notifications` | Notification records and delivery queue | notifications |
| `media` | Image and voice-note storage | — |
| `platform` | Rate limiting | — |

## Layers

```
src/app/**            pages, server actions, route handlers: parse input, call ONE use case, map errors to UI
src/server/**         use cases that span modules + after-commit effects (refunds, notifications, payouts),
                      provider wiring, auth/session. errand-steps.ts is the entry point for errand actions.
src/modules/*/        services: DB transactions, policy checks (asUser = RLS, asSystem = audited bypass)
src/modules/*/domain/ pure rules, no I/O: state machine, pricing, screening, contact guard
src/providers/**      adapters behind src/providers/types.ts
```

Lint enforces: modules never import Next.js, `src/app`, `src/server`, `src/ui` or concrete providers; `domain/` never touches the DB; `src/app` never imports tables or `drizzle-orm` (types are fine).

## Rules of thumb

- **Errand status** changes only through `errands/transition.ts` → `moveErrand()`, which checks `domain/state-machine.ts`. The Postgres trigger enforces the same table.
- **Quotes** come from `pricing/domain/errand-quote.ts` (`quoteErrand`, `customerTotalMinor`, `runnerTakeHomeMinor`). Don't call `quote()` with hand-built inputs.
- **Expected failures** throw a subclass of `DomainError` (`@/lib/errors`) with a stable `code`; the UI maps codes to translations.
- **Market-specific values** (currency, minor unit, phone region, time zone, locale, providers, fees) come from `MarketRecord` / the fee schedule. Out-of-request locale and deep links come from `src/server/links.ts`.

## Adding a market

Mostly data: a `markets` row (+ service areas, categories, fee schedule, runner rules) via the seed, a `messages/<lang>.json` if it brings a new UI language, provider keys in env. Optional: a split-number phone pattern in `messaging/domain/contact-rules.ts`.

Still needs code today: a provider adapter if the market uses a provider we don't have yet (`src/providers/**` + `registry.ts`); an entry in `db/seed/markets.ts` because edge routing reads it (`markets/static-routing.ts`); and an import in `src/server/render-notification.ts` for a new UI language.

## Adding ride-hailing

A new `rides` module beside `errands`, with its own `domain/state-machine.ts` + `transition.ts`, reusing `markets`, `identity`/`kyc` (drivers as a role), `pricing` (its own quote builder over the same primitives), `messaging` and `notifications`. Its use cases go in `src/server/ride-steps.ts`; its routes under `src/app/[locale]/[market]/(app)/rides`. Nothing in `errands` needs to change.

`payments` is the one shared module that is errand-shaped: the ledger is generic (accounts are keyed by `owner_type`/`owner_id`), but payment intents, refunds, top-ups, chargebacks and payout items have a required `errand_id`, and escrow functions take an errand row. Rides needs an additive schema change there (e.g. a nullable `ride_id` beside a now-nullable `errand_id`, or a generic subject reference) before it can take money.
