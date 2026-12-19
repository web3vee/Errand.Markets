# 09 — Open questions (product decisions I need from you)

## Decisions log

| Date | Decision |
|---|---|
| 2026-11-26 | All recommended defaults accepted. **Q0 = Option A** (Supabase Auth + Send-SMS hook; Termii NG, Twilio Messaging VC). **Q2 = yes** (Paystack: collect to platform balance, release via Transfers). |
| 2026-11-26 | **Visual direction A (Ledger)**. Direction B removed. |
| 2026-11-26 | **Q4/Q7 pricing:** the customer sets the price for each errand and can edit it while no Runner has accepted. The **first eligible Runner to accept** gets the errand. Runner offers are off. **No commission at launch.** Price can't change after acceptance (default). |
| 2026-11-26 | **Q1 items:** Runners buy items with their own money and are **reimbursed on delivery**. This replaces the brief's "Runners never front their own money". |
| 2026-11-26 | **Q4b:** no minimum errand price — customers set any price per errand. **Q22:** customer pays **after a Runner accepts** (brief's order). **Q4a:** **5% service fee**, paid by the customer, applied to the errand price (not to item costs — confirm if items should also carry it). **Q1a:** customer pays the **estimated item cost upfront** (held, settled against the receipt). Applied as fee-schedule version 2 (migration 0005); errands keep the version they were posted under. |
| 2026-11-26 | **Stage 4 built with:** min price / item cap **unset** (nothing enforced until decided); brief's payment order kept (accept → pay, Q22 still open); prohibited-items list **empty** until legal input; accepted defaults: expiry 48h, max 3 active errands per Runner, Q10 questions before acceptance, Q14 hold for review. |
| 2026-11-28 | **Stage 5 built with recommended defaults:** **Q1c** Runners front item money (receipt + amount spent recorded; settlement in Stage 6). **Q11** ratings two-way, blind, 7-day window. Disputes resolved by `ops` admins (release or refund; splits need Stage 6). Until payments exist, a sandbox-only "Mark as paid" step reaches `funded`. See 12. |
| 2026-11-29 | **Stage 6 (payments) decisions — all recommended defaults:** **Q5** customer cancels after paying → a **fixed** cancellation fee per market goes to the Runner, the rest (incl. service fee) is refunded; **amounts not set yet** (fee stays unset = no fee until configured). **Q6** Runner cancels after payment → customer chooses full refund or reopening; strike recorded, no money penalty. **Q17** always ask the customer to approve any amount over the item estimate (tolerance 0). **Q18** top-up declined → Runner buys within budget after the customer confirms in chat, otherwise cancel with no fee either side. **Q9 / Q1b** payouts: NG per errand on confirmation (Paystack Transfers); VC admin-approved bank batches **twice weekly**, four-eyes approval. **Q12** platform absorbs processing fees; chargebacks after payout recovered from future Runner earnings only if the dispute goes against the Runner. **Q1d** per-market item-cost cap set by admins (**amounts not set yet**). **Q3** VC card-only at launch (manual bank transfer can be added later). **Q4a** 5% service fee on the errand price only, not on items. |
| 2026-12-06 | **Supabase Auth and Storage replaced** (Q0 revised). Phone codes are ours, delivered by Termii (NG) / Twilio Messaging (VC); Google sign-in through **Firebase Authentication**; files in **Cloud Storage for Firebase**. **Supabase stays as the Postgres host only.** See 01 §3 and 10. |
| 2026-12-08 | **Error monitoring: Sentry** (proposed in 01, approved). Server, edge and browser errors; alerts for reconciliation findings, failed jobs and rejected webhooks; a cron monitor on the 5-minute sweeper. Personal data is scrubbed before sending. See 23. |

## Still open (blocking the stage shown)

| # | Question | Recommended default | Blocks |
|---|---|---|---|
| Q23 | **Business contact email** shown on the homepage. | Please provide the address. | Homepage |
| Q24 | **Live location rate** (safety, 15). How often a Runner's position is sent while in progress. | Every 30 s; at most one point kept per 20 s. | Built with default |
| Q25 | **Location retention.** How long Runner location points are kept. | 30 days (alerts keep their own snapshot). Confirm with counsel (NDPR / VC). | Built with default |
| Q26 | **Check-in timing.** When a Runner is asked "Are you OK?". | Start + 90 min (or deadline + 30 min); then every 60 min. | Built with default |
| Q27 | **Check-in answer window** before staff are alerted. | 15 min. | Built with default |
| Q28 | **ETA speeds** used for "about N min away". | Walk 4.5 / bicycle 12 / motorbike 22 / car 18 km/h × 1.3. | Built with default |
| Q29 | **Handover code required?** | Optional; finishing without it shows "not verified". Locks after 5 wrong tries. | Built with default |
| Q30 | **Who answers safety alerts** out of hours, and **emergency numbers** (NG 112; VC 911/999). | An on-call rota per market; confirm the numbers locally. | Launch |
| Q31 | **Health dashboard access** (16). Who sees `/admin/health`, including its money totals. | Ops and finance, per market. Aggregates only; no person is named. | Built with default |
| Q32 | **"Needs Runners" threshold** for an area. | Fill rate under 60% on at least 5 errands in the period. | Built with default |
| Q33 | **Health alerts.** Should a falling fill rate or a run of expiries notify ops, not just show on the page? | Yes, once a day to ops (push): low or falling fill rate, areas short of Runners, Runners backing out after payment (16). Thresholds are a first guess to tune once there's data. | Built with default |
| Q34 | **Rehire head start** (17). How long a saved Runner has before an errand opens to everyone. | 10 minutes. Lapse notifications go out with the 5-minute sweep, but the errand is visible to all as soon as the time is up. | Built with default |
| Q35 | **Who can be saved.** Any Runner, or only one who finished an errand for you? | Only a Runner whose errand with you was confirmed. Up to 50 per customer. The Runner is never told. | Built with default |
| Q36 | **Customer name on a rehire offer.** Runners don't see who posted before accepting (Q10). Should a saved Runner see the name? | No: "a customer you've done an errand for". Revisit if Runners ask. | Built with default |
| Q37 | **Inviting someone without an account** (18). Text them a link, or wait for them to sign up? | Wait: the invitation is matched to their verified number when they sign up. We don't send SMS to numbers we were given (consent, cost, spoofing). | Built with default |
| Q38 | **Who pays for a team errand** (18). The poster per errand, or the business monthly on invoice? | Either: per errand by default; monthly on invoice once finance turns it on for the business, with a credit limit and terms (22). | Built |
| Q39 | **What the budget counts** (18). | Price plus estimated items, before fees, for errands published this month (market time) that are live or done. Cancelled ones free their share. | Built with default |
| Q40 | **Late runs** (19). If posting is held up (an outage), post late or skip? | Skip if more than 60 minutes late, and tell the customer. A late errand could arrive after it's needed. | Built with default |
| Q41 | **Resuming a paused schedule.** Post the runs missed while paused? | No: carry on from the next run. | Built with default |
| Q42 | **Photos on scheduled errands.** | Not yet: uploads are tied to one errand and expire. Revisit by copying media per run. | Built with default |
| Q43 | **Team limits for scheduled errands.** Check the budget when scheduling, or at each run? | At each run, as for any errand; a run over budget is skipped and the customer told. | Built with default |
| Q44 | **A saved Runner offered first is no longer available** at run time. | Post to everyone instead of skipping the run. | Built with default |
| Q45 | **Reminders** before a run: when and how? | One push an hour before, not for a run less than an hour after the schedule was made. | Built with default |
| Q46 | **Tips** (20). When, how much, and does the platform take a cut? | For 14 days after confirmation, up to the errand's price unless the market sets a limit, no commission or service fee. Suggested 10/15/20%. | Built with default |
| Q47 | **What can't be switched off** (21). | Payments and disputes, safety, and account/verification messages, on every channel they use. Quiet hours never hold anything about an errand in progress. | Built with default |
| Q48 | **Invoice terms** (22). Who decides, how is it paid, what if it's late? | Finance staff, per business: a credit limit and 7/14/30 days. Bank transfer, marked paid by finance with the reference. Overdue blocks new charges until paid; no late fees. | Built with default |
| Q49 | **A deleted account's uploaded files** (14). How long are errand, proof, receipt and chat photos and voice notes kept as evidence? | 180 days after deletion, longer while a dispute or chargeback on the errand is open; the profile photo and unused uploads go at once. Confirm with counsel (08 BOTH-3). | Built with default |
| Q50 | **Invite rewards** (25). How much, for whom, and when? | Set per market by finance; off until then. Credit for both people when the invited customer's first errand is confirmed; a bonus to a Runner who invites a Runner, after 3 finished errands. At most 50 rewarded invites per person; claim within 30 days of joining. | Built with default |
| Q51 | **Promo code limits under load.** Reserve a use at checkout, or count at payment? | Count when checkout starts; two payments at the same moment can take a limited code one or two over. We honour the price shown. | Built with default |
| Q52 | **Credit on account deletion.** Pay it out, or let it go? | Credit is never cash; it is lost when the account is deleted (say so in the terms). | Built with default |
| Q53 | **Who sees a Runner's profile** (26)? | Customers who've had an errand with them (from acceptance), the Runner, and staff. Not public: names and areas only reach people they've worked for. Comments shown without the writer's name. | Built with default |
| Q54 | **Act on low ratings automatically?** | No. A watchlist for ops (recent average under 3.5, repeated one-stars, 3+ back-outs in 30 days); people decide. | Built with default |
| Q55 | **Email provider** (27). | Resend, one sender for every market, configured by environment. Needs a verified sending domain before going live. | Built with default |
| Q56 | **Are receipts tax invoices?** | No: they list what was paid. VAT invoices (Nigeria) and any EC requirements need finance and legal input before tax is charged. | Open |
| Q57 | **How much is the priority fee, and who gets it?** | 20% of the errand price in every market, all of it to the Runner; the platform keeps only its usual service fee. Set per market in the fee schedule. | Open |
| Q58 | **Price guidance from data** (29). How many taken errands like it before the suggested range comes from them rather than ops' starting range? | 20, from the last 90 days, most specific first: same area and distance, then same distance, then the kind of errand anywhere. | Built with default |
| Q59 | **"Raise the price" nudge** (29). When, how often, how? | Once per errand, 2 hours after posting or halfway to expiry if sooner (not with under 15 min left), push and in-app, suggesting the typical price (or the top of the range if it's already above typical). | Built with default |
| Q60 | **Starting price ranges** (29) per market and kind of errand, used until there's enough data. | Please provide (or ops set them at `/admin/pricing`). Until then a kind of errand shows no guidance until 20 errands like it have been taken. | Launch |
| Q61 | **Saved places per person** (31). How many places can a customer save? | 10, one per name. Built with default |
| Q62 | **Staff alert thresholds and reminders** (32). When should each kind of alert open, and how often should an open one remind? | Errands nobody took: 3 or more after 60 min. Support chats: 1 after 60 min. Identity checks, disputes, refunds: 1 after 24 h. Failed payouts, money mismatches, setup failures: at once. Remind every 4 hours until acknowledged or snoozed. Ops can change thresholds per market. Built with default |

## Blocking Stage 3 (auth)

| # | Question | Recommended default |
|---|---|---|
| Q0 | **OTP path.** Option A: Supabase Auth + Send-SMS hook (Termii NG / Twilio *Messaging* VC). Option B: provider-verified OTP (Termii Token / Twilio *Verify*) + custom session minting. See 01 §3. | **A** (decided 2026-11-26; replaced 2026-12-06 by our own codes + Firebase for Google) |
| Q8 | **KYC approval.** Provider "approved" → auto-approve the Runner, or always require admin approval too? | Admin approval required at launch (the brief asks for an approve/reject screen); make auto-approve a per-market toggle. |
| Q13 | Minimum Runner age? Required profile fields (photo, emergency contact)? | 18; profile photo required, emergency contact optional. |

## Blocking Stage 4–5 (marketplace, fulfilment)

| # | Question | Recommended default |
|---|---|---|
| Q7 | **Fixed-price errands:** when a Runner "accepts" a fixed price, is it auto-assigned (first come), or does the customer still pick among accepters? | Runner's acceptance = an offer at the fixed price; customer picks. Per-market option for auto-assign later. |
| Q10 | Can Runners **message the customer before acceptance** (questions on an open errand)? | Yes, one thread per Runner per errand; no phone numbers or exact address shown until funded. |
| Q11 | **Ratings:** two-way (customer ↔ Runner)? Blind until both rate or 7 days pass? | Two-way, blind, 7-day window. |
| Q14 | **Prohibited-item "flag for review"** matches: block outright, or publish and queue for admin? | Hold in `draft` with "under review" until an admin clears it. Hard-block list for clear cases. |
| Q15 | Default **errand expiry** when no offer is accepted, and **funding timeout** after accepting an offer. | 48h expiry; 30 min funding timeout. Both per-market config. |
| Q16 | Limit on concurrent active errands per Runner? | 3 (per-market `runner_rules`). |

## Blocking Stage 6 (payments)

| # | Question | Recommended default |
|---|---|---|
| **Q1** | **Item-cost advance.** "Runners never front their own money", but escrowed money isn't in the Runner's hands at the shop. How do Runners pay for items? (a) Platform transfers the item estimate to the Runner when they start (NG: instant via Paystack Transfers; VC: no automated rail, so it would need a manual admin transfer or would be unavailable). (b) Disallow purchase errands in VC at launch. (c) Runner fronts and is reimbursed (contradicts the brief). (d) Other (prepaid/virtual cards, pay-at-merchant). | **NG: (a).** **VC: your call.** Realistic options are (b), or (a) with an admin-approved advance and a cap. Advances are capped per market and only for Runners with N completed errands. |
| **Q2** | **Paystack escrow model.** Paystack has no hold feature, and subaccount splits settle automatically. OK to collect into the platform balance and release via Transfers? | Yes (04 §4). |
| Q3 | **SVG cash economy.** Card-only at launch, or also "bank transfer with reference, confirmed by admin" as a funding method? | Card-only at launch; design permits a `manual_bank_transfer` payment adapter later. |
| Q4 | **Fee bases.** Service fee = % of errand fee only, or of errand fee + item cost? Flat component? Min/max? Commission = % of errand fee only (never items)? Actual numbers per market? | Service fee on errand fee only, % + min; commission on errand fee only. **Numbers: please provide.** |
| Q5 | **Cancellation after funding.** Is the cancellation fee fixed or a %? Is the service fee refunded on cancellation? Does the platform take commission on the cancellation fee? | Fixed per market; service fee refunded; no commission on cancellation fee. |
| Q6 | **Runner-initiated cancellation after funding.** Full refund to customer, any penalty to the Runner (counts against acceptance rate), errand re-opened to other Runners? | Full refund **or** re-open (customer chooses); strike recorded; no money penalty. |
| Q9 | **Payout cadence & controls.** NG: pay out per errand immediately on confirm, or daily batch? Minimum payout? VC: batch schedule (daily/weekly)? Must the approver differ from the creator (four-eyes)? | NG: per errand on confirm. VC: twice weekly, four-eyes approval. |
| Q12 | **Processing fees & chargebacks.** Who absorbs Paystack/Scotia fees (platform from service fee, or passed on)? Chargeback after payout: recover from future Runner earnings? | Platform absorbs; chargebacks recoverable from Runner payable only if the dispute is resolved against the Runner. |
| Q17 | **Top-up tolerance.** If the actual item cost is slightly above the estimate (e.g. ≤5%), auto-approve, or always ask the customer? | Always ask at launch; per-market tolerance config set to 0. |
| Q18 | **Top-up declined.** If the customer declines a top-up: Runner buys what fits the budget, or errand cancelled (with/without fee)? | Runner buys within budget after customer confirms in chat; otherwise cancel without fee to either side. |

## Brand & homepage (Stage 2)

| # | Question | Recommended default |
|---|---|---|
| Q19 | Font: Inter, Geist, or Satoshi? (Satoshi is licensed via Fontshare: free, but check terms.) | Show both directions; Geist in one, Inter in the other. |
| Q20 | Accent colour preference, or should I propose? The logo is monochrome. | I'll propose two in Stage 2. |
| Q21 | Market detection: IP geolocation (Vercel `x-vercel-ip-country`) with manual switch, remembered in a cookie? Users outside NG/VC see the picker. | Yes. |
