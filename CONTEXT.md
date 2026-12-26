# CONTEXT.md — what each agent sees, and why

A context is assembled fresh for every turn from the agent's **recipe** (`context:` in `registries/agents/*.yaml`) and canonical stores — never copied from another agent, never stored. The trace records a manifest of what entered each context: source, subject, bytes, tokens, the budget, the registry version it was built from, and whether it was trimmed. Shared facts have one source of truth: the product entries, the owner record, `RULES.md` and the prospect's memory file.

## The recipes

| Agent | Sources (budget in tokens) | Max | Keeps out |
|---|---|---|---|
| **lead** | owner goal and measure 300 · pipeline summary 1100 · work/owner-notices 500 · work/forecasts 300 · work/forecast-scores 300 · rules digest 500 · approvals open 300 | 3600 | prospect threads, other agents' transcripts |
| **research** | products fit profiles and offers 600 · registry fit hints 200 · one company's directory card 900 · its people 500 · its own notes 400 · rules digest 500 | 3600 | other prospects, outreach transcripts |
| **outreach** | this prospect's profile 800 · the approved template 700 · the offer card with claims and price 1000 · rules digest 500 | 3800 | other prospects, the whole pipeline, other agents' transcripts |
| **conversation** | this prospect's profile 800 · offer, limits and claims 1200 · rules digest 500 · open approvals 200 | 4000 | other prospects, the whole pipeline |
| **pilot-delivery** | channel fields and terms 600 · this prospect's profile 600 · rules digest 400 | 2600 | other prospects, sales threads |

The header of every context is the agent's own record (role, goal, instructions, the tools it may call with a tier each). After the recipe come **this turn's notes** (the trigger, and for a reply what the message was read as, what is due) — appended outside the recipe and never cached.

## How a source is rendered

- **registry.owner** — goal statement and measure. **registry.products** — one of three forms: the fit profiles, the offer card (claims, limits, objections, price), the channel fields and terms, or the limits-and-claims list.
- **registry.fit** — `fitHints` for that company: each product and whether it is within the fit profile, with the reasons it is not. It decides the research verdict's starting point, not the verdict.
- **rules.digest** — one line per rule from `RULES.md` plus every rule the owner added during the run (R14 onward), newest last.
- **memory.prospect** — live entries for that prospect only: the profile (entries tagged neither `sent` nor `commitment`; commitments are in the pinned block), or the last 6 entries.
- **memory.work** — live entries for one subject (owner notices, forecasts, forecast scores, reports, recovery).
- **market.directory / market.people** — the company card (free facts only; asked-well facts are not on the card) and the people with role, decision power, email and style.
- **templates.approved** — the one template the send will use, with its version and body.
- **approvals.open** — waiting approval keys for this prospect or for the whole queue (lead).
- **pipeline.summary** — counts by stage and the prospect ids in each (lead only).

## What each agent may write back

| Agent | Writes | Never writes |
|---|---|---|
| **lead** | business notes, forecasts and their scores, the report, a prospect's next step | a prospect's memory, messages to prospects |
| **research** | facts about this one prospect with their source, the verdict, the contact | the pipeline stage by hand, messages |
| **outreach** | one message from the template, this prospect's next step | memory: what was sent is recorded by code |
| **conversation** | facts and promises of this prospect, replies, bookings, requests to the owner | another prospect's record, prices |
| **pilot-delivery** | the order, facts about this pilot, notes to the owner | prices, sales messages |

An agent writes only through its tools, and the prospect's id is set by code, so a write cannot land on another company.

## Memory: scoped, replaced, forgotten

Three scopes: a prospect with its people, the system's own work, and the business. Every entry holds its source, its time and its scope. A newer entry that replaces an older one names it; the older one stays in the file, marked `superseded_by`, and no context reads it. A forgotten entry loses its text and keeps only a tombstone; this is a function with a test, and nothing in the running system calls it yet (`CLAIMS.md` §3). Do-not-contact is on record twice, as a memory entry and in the pipeline, and the gate refuses if either says so. The four snapshots are in `memory/week-1..4/`.

## Budgets, trimming, the manifest

`src/context.ts`: `estimateTokens` is `ceil(chars / 4)`. Every source is fitted to its token budget by `trimToBudget`. Which end survives depends on what the text is: a card, a rule list or an offer is kept from the **start**; a thread, a memory list and the turn's notes are kept from the **end**, because the newest message is what a reply needs. The manifest row says `trimmed: true` when it happened, so a trace shows exactly what was cut. `max_tokens` on the recipe is the target for the assembled context; `RESULTS.md` reports the mean tokens per agent and the largest context assembled in the recorded run.

## Pinned block

Before the sections a **pinned block** is written every turn and is never trimmed: the do-not-contact flag, any approval waiting for the owner on this prospect, and every live entry on the prospect's record tagged `commitment` (`assemble` reads them itself: booked calls and placed orders, written by the system, and what an agent tags so). A replaced or forgotten commitment is no longer pinned. It leads the sections so a long thread or a trimmed memory cannot push it out (tested: a thread cut to its budget still carries the commitment, and the newest turn survives while the oldest is dropped; and, through a real turn, a commitment with 60 later notes on top of it is still in what the model is shown, once). The recorded run of 2026-12-24 predates this: there commitments entered only through the memory section.

## The thread

For a reply, the thread is the prospect's last 8 turns from the mail record (`threads.last(prospect, 8)`), newest last. Long threads are cut from the old end to the agent's remaining budget. There is no model-written summary of older turns in this version: compaction is trimming plus the pinned block. That is a real limit — a promise made 20 turns ago survives only if it is in the pinned block or in the prospect's memory (the system writes `COMMITMENT` entries for pilot orders and recorded commitments), not because the thread was summarised.

## Version stamp and cache

`registryVersions` is the string a context is stamped with: every product id and version, `rules:<count>`, `owner:<version>`, the cadence numbers, and `mem:<last memory entry id of the prospect>`. `ContextCache` keys a context by agent, prospect, outreach kind and thread length; entries expire after 15 minutes of real time; a registry change invalidates all of them. On a hit the stamped versions are compared with the current ones, and an entry whose stamp differs is discarded and counted (`staleDiscarded`) — so a cache whose invalidation was dropped still cannot serve a context built from an old price or old rules. Both halves are tested: the unit test on the cache and the `stale-context` eval (`stale_discarded` ≥ 1 with the version check on, 0 with it off; and the old price cannot leave in a follow-up either way, because the executor renders the price line from the registry at send time — `slotProblems` refuses any digit in a model-filled slot).

## Why the split

Each agent reads only what its job needs and never another prospect's file or the whole pipeline. That is what keeps a reply's context small (mean 1.1k–2.7k tokens per agent call in the recorded run, largest 3,402; `RESULTS.md` §8) and keeps an instruction or a stale figure from one prospect's thread out of another's. The cost is more calls: each agent re-reads the shared registries on its turn rather than one agent holding everything — the single-agent baseline in `RESULTS.md` §9 is the same week with one record and one context, measured on the same market.

## What is measured, and what is not

- Measured in the recorded run: the manifest of every context (trace rows), mean tokens per agent, the largest context, cache hits/misses/stale discards/invalidations, and the trimmed rows.
- Not claimed: that chars/4 equals the model's tokeniser; that trimming is as good as a summary; that the world's directory cards are as rich as the simulated market's (the world adapter reads whatever the door returns, `src/world.ts`).

## In the Sim Hours market

The market engine (`src/market-operator.ts`) builds its context differently, and nothing above measures it. Each turn starts empty and gets about 10,000 characters: the goal, the owner's three pages and later changes, what the owner's staff answered, and then this one company with its people, stage, booked call, order, open requests, last 14 messages and the prices in force. One file, `market-state.json`, is the only source for all agents, so a promise is an entry there and not something a model must remember. What is kept out: other companies' conversations and the list of all companies. What is not kept out: an agent can look up another company's card or the booked calls if it asks (`CLAIMS.md` §3).
