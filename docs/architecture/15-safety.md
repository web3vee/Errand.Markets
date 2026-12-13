# 15 — Safety during an errand

Before this, the platform protected money well but people very little. Once a Runner pressed "Start errand", nothing happened until "Mark as done". This stage adds four things for the time while an errand is in motion:

1. **Live location**: the Runner shares where they are while the errand is in progress. The customer sees roughly how far away they are, and staff can see the recent trail.
2. **"Get help"**: either side can alert the safety team in one tap. For a Runner, their emergency contact also gets an SMS.
3. **Check-ins**: a Runner who is taking much longer than expected is asked "Are you OK?". If they don't answer, staff get an alert.
4. **Handover code**: four digits the customer reads out at the door. If the Runner enters it, the handover is confirmed.

Every number below is a recommended default awaiting your decision (09: Q24–Q29).

## Flow

```mermaid
sequenceDiagram
  actor C as Customer
  participant App as Errand.markets
  actor R as Runner
  actor S as Safety staff (ops / support)
  Note over C,R: funded: "Get help" + emergency numbers appear for both
  R->>App: Start errand
  App->>App: handover code created (customer only); first check-in due at +90 min
  R->>App: Share live location (every 30 s while the page is open)
  C->>App: Where is my Runner? (every 30 s): about 1.1 km · roughly 4 min
  alt Runner is slow
    App-->>R: "Are you OK?" (push + SMS)
    R->>App: I'm OK → next check-in in 60 min
    App-->>S: no answer in 15 min → "Missed check-in" alert (push + SMS)
  end
  alt someone asks for help
    R->>App: Get help (position from the phone, or the last shared point)
    App-->>S: "A Runner asked for help" (push + SMS)
    App-->>R: (Runner only) SMS to their emergency contact with a map link
    Note over C: the customer is NOT told
    S->>App: I'm handling this → "Our safety team is on it" to the Runner
    S->>App: Resolve (note required)
  end
  C-->>R: reads the handover code at the door
  R->>App: Mark as done + code → handover verified (shown to the customer and staff)
  Note over App: sharing stops; the customer can no longer see the Runner's location
```

## What each person sees

| | Customer | Assigned Runner | Ops / support admin (own markets) |
|---|---|---|---|
| "Get help" + emergency numbers | `funded`, `in_progress`, `completed_pending_confirmation`, `disputed` | same | — |
| Their own alert and its status | yes | yes | all alerts, `/admin/safety` |
| The other side's alert | **never** | **never** | yes |
| Runner's latest location | only while `in_progress` | their own | the trail (last 30 points) |
| Handover code | yes | **never** (entering it is the proof) | yes |
| Whether the handover was verified | yes | yes | yes |
| Phone numbers and emergency contact | — | — | yes, on the alert page |

Alerts are kept out of `errand_events` on purpose. The errand timeline is shown to both parties, and telling the other side that someone asked for help could put that person at more risk.

## Decisions applied (recommended defaults)

| # | What | Default | Where |
|---|---|---|---|
| Q24 | How often location is sent | Every 30 s from the Runner's page; the server keeps at most one point every 20 s | `SHARE_INTERVAL_SECONDS`, `MIN_POINT_INTERVAL_SECONDS` |
| Q25 | How long points are kept | 30 days, then the sweep deletes them. Alerts keep their own snapshot of the position | `LOCATION_RETENTION_DAYS` |
| Q26 | When check-ins happen | First at start + 90 min, or deadline + 30 min if later; then every 60 min after an answer | `CHECK_IN_*` |
| Q27 | How long to answer a check-in | 15 min, then a `missed_check_in` alert (one open per errand) | `CHECK_IN_ANSWER_MINUTES` |
| Q28 | Speeds used for "about N min" | Walking 4.5, bicycle 12, motorbike 22, car 18 km/h, × 1.3 for roads; display only | `CITY_SPEED_KMH` |
| Q29 | Handover code required? | Optional. The Runner can finish without it, and it then shows as "not verified". Locks after 5 wrong tries | `HANDOVER_MAX_ATTEMPTS` |
| — | Emergency numbers | NG `112`; VC `911`, `999`. **Please confirm with someone local.** | `emergencyNumbers` in `db/seed/markets.ts` |

All of these live in `src/modules/safety/domain/safety.ts`, except emergency numbers, which are per-market config.

## Limits to be honest about

- **Location only works while the app is open.** A PWA can't track location in the background, and iOS stops it as soon as the app is closed. The Runner's page says so. Background tracking needs a native app.
- **A position is approximate.** Accuracy comes from the phone and is shown to staff (± m). Distance is a straight line × 1.3, not a route. There is no map tile provider yet: "Open in maps" hands the point to the phone's map app.
- **Who answers alerts.** Alerts go by push + SMS to every active ops and support admin of the market. Nobody is "on call" yet: you need a rota so that someone answers at 2 a.m. (Q30).

## Data and security

- Tables: `errand_locations` (append-only apart from the retention purge), `safety_alerts` (no deletes; only the handling fields change; resolved is final), `handover_codes` (code never changes; verification is final). New columns: `errands.check_in_due_at` / `check_in_prompted_at` and `markets.emergency_numbers`.
- Migrations `0026_safety` (generated) and `0027_safety_security` (RLS, privileges, triggers). Clients have `SELECT` only; every write goes through `src/modules/safety/service.ts`.
- Triggers enforce that a point comes from the errand's assigned Runner while it is `in_progress`; that an SOS comes from the customer or the assigned Runner; and that everything stays within the errand's market.
- `POST /api/errands/:id/location` (Runner) is rate-limited to 12/min per user; `GET` (customer view) to 30/min.
- Staff actions are written to `admin_audit_log` (`safety.acknowledge`, `safety.resolve`).
- **Account data:** "Download my data" now includes `locationsShared` and `safetyAlertsRaised` (without staff notes). Deleting an account deletes the locations that person shared as a Runner. Their alerts stay, as evidence, like disputes.

## Notifications

| Type | To | Push | SMS |
|---|---|---|---|
| `safety_alert` | ops + support admins of the market | ✓ | ✓ |
| `safety_check_in` | the Runner | ✓ | ✓ |
| `safety_acknowledged` | whoever asked for help | ✓ | ✓ |
| `safety_resolved` | whoever asked for help | ✓ | — |
| emergency-contact SMS | the Runner's emergency contact (not a user) | — | ✓ (market's SMS provider, market's default language) |

## Tests

- Unit `tests/unit/safety-domain.test.ts`: check-in timing, point validation and throttling, ETA, handover code rules.
- Integration `tests/integration/safety.test.ts`, run for every market including the test-only XW: RLS (the Runner can never read the code, the other party can never see the alert, the customer loses the location once the errand is done, staff in other markets see nothing); triggers; throttling; check-in sweep and de-duplication; acknowledge/resolve with scope, notes and audit; purge; export.
- E2E `tests/e2e/safety.spec.ts`: faked GPS → the customer sees the distance; "Get help" → staff alert page → acknowledge → resolve; wrong then right handover code.
