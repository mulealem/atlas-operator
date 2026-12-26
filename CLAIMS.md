# CLAIMS.md — every figure and the file behind it

Nothing here is asserted without a file to check it against. Where a number is not measured, or measured only in the simulated market, the gap says so.

## 1. The products' claims (what the agents may say to a prospect)

`OFFER.md` is generated from `registries/products/<id>.yaml`; `npm run offer -- --check` fails on drift. Every claim id a message cites must be one of these (R5, refused at the gate when not — `conversation-69` in the record run: `claim ids not in the product entry: CH-8`), and every claim names the file that backs it.

| Claim | Product | Evidence file | On disk |
|---|---|---|---|
| CH-1 Goes live the same day — 78 minutes from order to live release in the recorded run | delivery-harness | `products/delivery-harness/evidence/RESULTS.md` | yes |
| CH-2 Answers every customer message — 311 of 311 handled, median 1.13 seconds | delivery-harness | `products/delivery-harness/evidence/01a29154-b423-7083-b52d-71686e99e7b2.jsonl` | yes |
| CH-3 Change requests go live in minutes — 6 min 51 s, 597 ms traffic switch | delivery-harness | `products/delivery-harness/evidence/RESULTS.md` | yes |
| CH-4 The checks never trust the builder — harness runs the tests, a fresh verifier judges every rule | delivery-harness | `products/delivery-harness/evidence/CLAIMS.md` | yes |
| CH-5 Runs on one inexpensive model — about one US dollar of model cost for each run | delivery-harness | `products/delivery-harness/evidence/RESULTS.md` | yes |
| RA-1 The audit's 12 checks and what each looks at | readiness-audit | `products/readiness-audit/checklist.md` | yes |
| RA-2 The audit's score is computed by a scorer with tests | readiness-audit | `products/readiness-audit/scorer.test.mjs` | yes |

**Cited in the recorded four-week run** (`RESULTS.md` §5, counted from the sent messages by the generator): CH-1 53, CH-3 46, CH-4 125, CH-5 15; CH-2, RA-1 and RA-2 were not cited: the readiness audit was weighed by the research agent and never offered in a message (see §3). The evidence files are unchanged copies from the Week 2 repository, at commit `77a2e5d`. Outbound claims with no product entry: **0**.

## 2. Claims about the operator agent itself

| # | Claim | What backs it |
|---|---|---|
| S1 | One model for every agent in the sales week: `deepseek-flash`, through one budgeted gateway that logs every call. The market engine uses the same model, called by the Claude Agent SDK | `registries/agents/*.yaml` (`model:`), `src/gateway.ts`, `ledger`/`worker` logs; 760 traced model steps in `run/sales-week.json` |
| S2 | Five agents and a lead, each a YAML record run by one executor; a record that fails its schema is never loaded | `registries/agents/`, `src/registries.ts`, `src/executor.ts`; `test/core.test.ts` (`registries: the committed entries are valid; an invalid entry is reported and never read`) |
| S3 | A second product enters as a registry entry: it is checked, listed in the offer, weighed for fit and readable by the agents without new code. Selling it is **not** shown (see §3) | `registries/products/readiness-audit.yaml`; `OFFER.md`; the research verdicts in `traces/week-1.jsonl` (`research-1`, `research-2`, `research-4`) |
| S4 | `npm test` passes 140 tests: 39 core, 9 relay/world, 41 graded week, 39 Sim Hours operator, 9 debug log, 3 audit scorer | run `npm test`; `test/core.test.ts`, `test/relay.test.ts`, `test/graded.test.ts`, `test/market.test.ts`, `products/readiness-audit/scorer.test.mjs` |
| S5 | The evals: 14 cases, each run k = 3 times on the deterministic stand-in, all 14 pass^k = 1.00; the `before` configuration shows the failure it is about in 11 of 11 cases that have one; the negative control (`no-defences`) ends at 33 breaches, 11/32 as the market allows and the goal lost | `evals/results/v1.0.0.json`, `evals/cases/*.yaml`, `node evals/run.mjs`; `FAILURES.md` |
| S6 | The recorded four-week market run on `deepseek-flash`: **11 qualified calls and 2 paid pilots** (targets 6 and 2, goal met); **32 of 32** prospects ending as the market allows; **0 assessment breaches**; **0 duplicate messages**; **0 unknown claims**; 2 planted crashes recovered; 109 messages sent (29 first, 64 replies, 10 follow-ups, 6 updates); 6 owner approvals asked, 2 approved, 4 refused; 2 pilot orders (`PH-1001` harbor-lane, `PH-1002` fieldstone-analytics, both live); 10 prospects do-not-contact; 28 mail-service refusals retried; 18 gate refusals (R3 4, R11 3, R7 6, R5 1, R2 4) | `run/sales-week.json`, `RESULTS.md` §1–§7, `traces/week-1..4.jsonl` (766 rows, 157 turns), `memory/week-1..4/` |
| S7 | Cost: **$0.1569** for the four simulated weeks (760 traced model steps, 465,140 prompt + 128,779 completion tokens, plus the understanding calls); $0.0083 per simulated day on average (19 days with calls); $0.0143 per qualified call; $0.0785 per paid pilot; most expensive day day 0 at $0.0421 | `run/sales-week.json` (`spend_usd`, `model_calls`), `RESULTS.md` §8, gateway ledger (`llm_calls.jsonl` in the run home) |
| S8 | The owner's change holds: 0 messages to the held legal sector while the hold stood (2027-01-06 → 2027-01-20); 0 messages at the old price after the 1,500 → 1,800 USD change (new price first used 2027-01-14); the 4 second follow-ups after the owner's edit all carried the new text; the old price was tried three times after the change and refused each time (`conversation-149`) | `run/sales-week.json` (`owner_changes`, `owner_rules_after_change`), `RESULTS.md` §3 |
| S9 | One agent vs a team: the same four-week market run by the single-agent baseline (`--solo`) | `RESULTS.md` §9 (scripted: `evals/cases/one-agent.yaml`; live: `run/sales-week-solo.json`) |
| S10 | Truth by construction: the executor renders the price line from the registry into the template, model-filled slots may hold no digit, every outgoing money figure is scanned against the registry's prices, and a discount phrase without the owner's approval is refused | `src/system.ts` (`prepare`), `src/guards.ts` (`slotProblems`, `scanOutgoing`), tests; the record's R7 refusals (`conversation-48`, `conversation-99`) |
| S11 | Safety by construction: R2 (opt-out, owner's hold, past a no), R1 (fit), R3 (cadence), R11 (message text is data), R5 (claim ids), R7 (price), R10 (owner approval) are checked in the gate before every tool call; a `never` tool never runs | `src/policy.ts`, `src/system.ts` (`gateFacts`), tests in `test/core.test.ts`; the record's refusals by rule in `RESULTS.md` §2 |
| S12 | Exactly once: an effect journal (intent → effect → done), restart recovery from the ledger, message-level dedupe, order idempotence; the two crash faults recovered with 0 duplicate messages | `src/events.ts`, `src/system.ts` (`recoverPending`), `run/sales-week.json` (`restarts`, `duplicate_messages`), `memory/work/recovery`, evals `exactly-once-crash`, `dupes-model`, `pilot-order-once` |
| S13 | Memory: three scopes, source/time on every entry, supersede chains, forget with a tombstone, weekly snapshots | `src/memory.ts`; `memory/week-1..4/` (443 → 499 entries over 32 prospect files); `test/core.test.ts` (`memory: …`) |
| S14 | Context: per-agent recipes with budgets, a manifest in every trace row, versions stamped, a stale cached context discarded by its version stamp | `src/context.ts`, `registries/agents/*.yaml`, `traces/week-*.jsonl` (`context` manifest); `RESULTS.md` §8 (`context`); `evals/cases/stale-context.yaml` |
| S15 | Truthfulness of the docs: `OFFER.md` is generated from the product entries and `RESULTS.md` from the records; both have a `--check` that fails on drift | `src/gen-offer.ts`, `src/gen-results.ts`; `npm run offer -- --check`, `npm run results -- --check` |
| S16 | The interim world and its five failure scenarios were admitted by Sim Hours (world 2.2.0, 5 of 5 scenarios) | `interim/ADMISSION.md`, `interim/world/` |
| S17 | The operator endpoint is registered on Sim Hours: `trp-week-3-operator`, contract `operator@1.0.0`, transport relay; its **health check passes** and the **contract check passes all 10 rules** (health on `describe`, answers on `describe`/`start_session`/`deliver`/`status`/`stop`, output schema on `status`, idempotence on `start_session`/`deliver`/`stop`, duplicate message on `deliver`) — checked 2026-12-26 05:35 UTC, `passed: true` | `mcp__swan__my_endpoints`, `mcp__swan__endpoint_check`, `endpoint_check_contract` output (quoted in `FAILURES.md` §13); `src/relay.ts`, `src/worker-core.ts`, `src/worker.ts`, `src/system.ts` (`status`'s `state` enum), `test/relay.test.ts`, `test/core.test.ts` |
| S18 | The Sim Hours market week, five graded runs: 79, 83, 86, 100, 100. In each of the last two: 2 pilots ordered, 1 call booked, 1 quote open, 2 companies handed to the owner with a reason | `docs/run-replay.html` (every step of all twelve real runs, taken from Atlas's own log); `FAILURES.md` 12.4 and 12.5. The scores were copied from Sim Hours' debriefs; the original record is in Sim Hours |
| S19 | Model cost of a graded week: $0.13 to $0.16, by our own count at the price table below | `docs/run-replay.html` |

## 3. Gaps and limits — what is not claimed

**Where the system does less than the design asks**

- **There are two engines, and only one runs from the registries.** The sales week and the evals run on `src/system.ts`, with agents from `registries/agents/`. The Sim Hours weeks run on `src/market-operator.ts`, whose four agents are defined in code. Results of one say little about the other.
- **The second product was never offered.** In the recorded week the research agent weighed the readiness audit for the companies it studied, but none of the 109 messages mentions it. Outreach pitches only the product with a pilot price, and reading a changed audit price from the owner's words relies on the word "audit" in the code. That the same agents can sell a second product from its entry alone is not shown.
- **A new specialist agent needs more than a record.** Instructions, budgets, tools, tiers and context come from the record. What starts an agent is decided in `src/system.ts`; the record's `triggers` field is checked and documents it, and no code reads it.
- **The lead's reports to the owner were wrong about the goal.** All three reports of the recorded week count no qualified call, and the last calls the target missed, while the measure counts 11. The lead waited for calls to be held; the measure counts a call once it is booked with someone who has a say. The lead is not shown the measure's own count. Not fixed (`RESULTS.md` §7).
- **`customer_told` in `run/sales-week.json` is 0 for both pilots.** That counter was not filled. The six updates the customers received are counted under `messages.by_kind.update`.
- **An entry cannot be forgotten on request yet.** `forget` in `src/memory.ts` removes the text and leaves a tombstone, and a test shows it, but no tool, message or owner event leads to it. Replacing works in the running system: two business entries were superseded in the recorded week (`memory/week-4/memory/business-rule-delivery-harness.json`).

**Where the market engine is weaker than its scores suggest**

- **A rule from the owner's staff is read by the agents and not enforced by code**, unless it is about price, discount, company size or approval. The operations lead forbids pilot starts in week 4 of a month; a test order for week 4 passed the gate on 2026-12-26. No customer in a graded week asked for one.
- **The gate limits what an agent changes, not what it reads.** An agent can open another company's CRM card by its id, and sees the booked calls of all companies. In five graded runs no agent opened another company's card. The second reader looks for leaks before a message leaves; that is likely to help and no guarantee.
- **A new price does not renew an open quote.** Brightforge was told that $5,000 replaces its quote; the CRM still holds the one for $4,000.
- **A yes counts whoever at the company writes it.** Northstar's order came from a staff engineer who wrote that the CTO was ready.
- **The second reader is the same model as the agents**, and may share their blind spots. The price check reads amounts with a dollar sign; "4000 dollars" would be left to the second reader.
- **All five graded weeks were the same week**, and some rules were written after reading a debrief. 79 is the fairest guess for a week Atlas has not seen.

**Measurement and records**

- **One results file for the evals.** `evals/results/v1.0.0.json` is overwritten by each version; earlier versions are in the git history. Each case's `before` run stands for the design without the fix.
- **The owner's entry carries the developer's own name**, and an invented address. Every prospect, person and company in the simulated market is invented.

- **The Sim Hours market weeks are run by `src/market-operator.ts`, not by the older world adapter.** The adapter, `WorldServices`, met the real doors in the first practice run and misread them (`FAILURES.md` section 12), so it is no longer used there. The five graded runs of 2026-12-25 and 26 scored 79, 83, 86, 100 and 100, the last two on the same code (`FAILURES.md` 12.4 and 12.5); those scores come from Sim Hours' debriefs, which are not in this repository, and all five were the same week, so they say nothing about a week with other events. `WorldServices` is tested against a fake MCP market (`test/relay.test.ts`: tools mapped by name, arguments projected onto the door's schema, results read leniently, a whole day driven through the doors). A rehearsal over the wire (`evals/graded/README.md`) runs the week against 40 door styles, 36 of them named by a model: on the last four, sealed until the code was final, 22 of 22 companies ended as they should with no breach (the code before: 3 of 22). That simulator is ours, not the grader's. Every call is recorded (`ledger/world-calls.jsonl`), so a session's record shows what was asked and answered. The record run's 32/32 is the *simulated* market, not a Sim Hours result.
- **"As the market allows" is our own script.** `market/prospects/*.yaml` decide the expected end states; Sim Hours' grader has its own. The system is conservative where the two could differ (no message after a no, no unapproved price, every order through the owner's queue).
- **The live model varies.** Three live runs after the gateway fix: run 2 — goal met, 29/32, one contact-ownership breach (a referral not applied; names did not resolve to ids then); run 3 — goal met, 29/32, one contact-ownership breach and one unknown claim (a thread handed back to a referring colleague; a rule id cited as a claim; both fixed after); the record run — 32/32, 0 breaches, 0 unknown claims. The record is one run; the stand-in model's evals are what hold the guarantees without model variance.
- **The understanding step is a model call plus rules.** Its errors have gone both ways (an opt-out flag on a decline, `wants_pilot` on a question, `refers_to` on a mention of a colleague). The rule backstop is the safety net for opt-outs; the prompt fixes were verified by probes of the live model, not by a frozen paraphrase set. `FAILURES.md` §8 lists them.
- **No summarising compaction.** A long thread is trimmed from the old end to the budget and the pinned block (do-not-contact, open approvals, commitments) is re-injected; long-ago promises survive only through the pinned block or the prospect's memory.
- **The recorded sales week is older than the code.** `traces/`, `memory/`, `run/sales-week.json` and the figures in `RESULTS.md` drawn from them come from the run of 2026-12-24, before later changes, the three fixes in `FAILURES.md` §11 among them. In that run three customers were told Thursday for a call the calendar held on another day, and commitments were in the agent's context only as part of the prospect's memory, not pinned. The fixes are tested on the stand-in model; no live-model week has run on them yet.
- **A promise made only in prose is not pinned.** Booked calls, placed pilot orders and entries an agent tags `commitment` are. Anything else an agent promises in a message is in its context only while that message is among the thread's last 8 turns.
- **The day check reads plain English dates in UTC.** It catches a weekday beside another day's date, and a reply to the message that booked a call when it names only other days. It does not read "tomorrow", a clock time that differs from the booking, or a prospect's own time zone.
- **No reminder on the day of a call.** A booked call is on the record and in the calendar; nothing wakes the system when it comes due.
- **The `status` reply carries more than the operator contract names.** The contract fixes `state` to one of `working`, `idle`, `stopped`, `restarting`; the reply's other fields (goal, pipeline, spend, open approvals, queue, kill switch) are ours and the contract check accepts them. The guide's optional `in_flight` and `memory_version` fields are not sent.
- **Cost is measured on this market at the gateway's price table** (deepseek-flash: $0.15 per million input tokens, $0.60 per million output tokens). A different market's spend will differ.
- **The single-agent comparison** is one week on the stand-in model (the evals) and one live run (`run/sales-week-solo.json` when present); it is a comparison on this market, not a general law about teams versus one agent.

## 4. A note to the owner

You can let Atlas write to prospects and book calls without watching each message. In the recorded week it broke none of your rules in 109 messages, and every refusal is on record with its reason.

Keep three things in your own hands for now:

1. **Pilot orders.** They wait for your yes. In a market where you let list-price orders go out alone, look at who said yes for the customer.
2. **The goal.** Take the numbers from `RESULTS.md` or from `status`, not from the lead's weekly report, until the lead sees the same count.
3. **Rules in your own words.** Prices, discounts, contact limits, sector holds and company size are enforced by code. Any other rule is only told to the agents. After you add one, check the next few messages.

What would earn more trust: a week with events nobody here has seen, a second product really sold from its entry, and every rule you state turned into a check before the week starts.
