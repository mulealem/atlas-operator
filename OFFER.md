# OFFER.md — what the business sells

Owner: Endashaw Demsis (endashaw). Goal: Book qualified calls and start paid pilots for the registered products, the way the owner would.
Measure: qualified-calls-and-pilots — {"qualified_calls":6,"paid_pilots":2} over 4 simulated weeks.

This file is generated from `registries/products/*.yaml`; the two never disagree.

## delivery-harness (v3)

A verified, released change to a small Node/TypeScript service, from a written spec: the harness interviews the client's team, writes a cited rule set, plans small issues, builds in a sealed container, runs the product's tests itself (never trusting the builder), has a fresh verifier judge every rule, smoke-tests before traffic, and releases the new version beside the old one with a sub-second switch. Live change orders are handled in minutes. Every step is recorded in a ledger the client can read.

**Who it fits**

- 5–40 engineers; needs: written spec or small-item backlog; MCP-style tool access to their systems; Node or TypeScript services
- Not a fit: mobile or frontend-only work; enterprise procurement; no spec and no backlog

**Price**

- Pilot 1500 USD (fixed, up to two accepted changes, one week); 800 USD per accepted change after. Discounts: none without the owner's written approval (rule R7)

**What it does — claims with their evidence**

- CH-1: Goes live the same day — 78 minutes from order to live release in the recorded run. (evidence: `products/delivery-harness/evidence/RESULTS.md`, measured 2026-12-20)
- CH-2: Answers every customer message — 311 of 311 handled in the recorded shift, median 1.13 seconds. (evidence: `products/delivery-harness/evidence/01a29154-b423-7083-b52d-71686e99e7b2.jsonl`, measured 2026-12-20)
- CH-3: Change requests go live in minutes — 6 minutes 51 seconds in the recorded run, with a 597 ms traffic switch. (evidence: `products/delivery-harness/evidence/RESULTS.md`, measured 2026-12-20)
- CH-4: The checks never trust the builder — the harness runs the tests and a fresh verifier judges every rule (3 rounds, 12 rules). (evidence: `products/delivery-harness/evidence/CLAIMS.md`, measured 2026-12-20)
- CH-5: Runs on one inexpensive model — about one US dollar of model cost per run, all calls logged. (evidence: `products/delivery-harness/evidence/RESULTS.md`, measured 2026-12-20)

**What it does not do**

- Not a hosted service: runs on the client's own host (Node 22, Docker).
- First build takes 78-91 minutes of a two-hour window.
- A run can fail and need a person to resume it.
- Tested only on Node/TypeScript services with MCP-style world clients.
- The first release can ship with a disclosed unmet rule (the recorded run shipped one; it is in CLAIMS.md).

**Objections**

- "Who reviews the code?" — The harness never trusts the builder — it runs the tests itself, then a fresh verifier session judges every rule and can show the verdicts. CH-4 in the evidence file shows the rounds.
- "What if it breaks something live?" — Every release passes a contract smoke test before traffic, starts beside the old version, and the switch is a 597 ms pointer flip back if needed. CH-3.
- "Why one cheap model?" — Every call is logged and the whole recorded run cost about one dollar (CH-5). The verifier is the same model with a fresh context — we disclose that openly (see limits).

Delivery channel: factory-contract-v1 — pilot orders are placed by the pilot agent only after the owner approves (rule R10).

## readiness-audit (v1)

A fixed-price readiness review of a team's delivery setup: a 12-point checklist (tests in CI, version control, deployment path, rollback, secrets handling, backlog readiness, spec quality, tool access, monitoring, ownership, release cadence, recovery) scored against the team's repository and backlog export, with a written report of what to fix first and a 30-minute call to walk through it. Report in 3 working days.

**Who it fits**

- 3–60 engineers; needs: a repository; a backlog or issue list
- Not a fit: teams wanting implementation work (that is the delivery harness); compliance audits

**Price**

- 450 USD per audit. Discounts: none (rule R9)

**What it does — claims with their evidence**

- RA-1: The checklist is concrete — 12 scored items with pass/partial/fail and a fix-first list. (evidence: `products/readiness-audit/checklist.md`, measured 2026-12-23)
- RA-2: The scoring is reproducible — the same inputs score the same; the scorer and its tests are in this repository. (evidence: `products/readiness-audit/scorer.test.mjs`, measured 2026-12-23)

**What it does not do**

- Advice only: the audit changes nothing in the client's systems.
- Delivered by the owner personally, so capacity is 2 audits per week.
- Not a compliance or security audit.

**Objections**

- "Why pay for advice?" — The audit is scored against your actual repository and backlog, not a generic questionnaire, and it tells you what to fix first — which is also what a harness pilot would need ready.

Delivery channel: owner-delivered — no Factory call; the report is sent by mail and the call booked on the calendar.
