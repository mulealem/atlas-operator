# ARCHITECTURE.md — how the operator agent is built

Atlas runs sales for the products its owner registers. One model (`deepseek-flash`), one executor, five agent records, one market behind a `Services` boundary, two stores (ledger and channel), and one loop that turns events into actions under the gate.

## The loop

```
deliver(event) → EventQueue (claimed by event id on arrival, worked in order)
  → dispatch by class: mail · owner.decision · owner.change · pilot.status · schedule.tick · stop
      → agent turn (executor): context from the agent's recipe → model → ONE JSON action
          → prepare (executor fixes the key, renders the template, fills the price)
          → gate (tiers + R1–R13) → tool handler (journaled effect) → trace + memory
      → sweep: research new companies · first contacts · follow-ups · refused replies retried ·
               pilot watch · weekly review (forecast, score, report)
```

## Agents are records, not code

`registries/agents/*.yaml` — `lead`, `research`, `outreach`, `conversation`, `pilot-delivery`, plus `evals/solo/solo.yaml` (the single-agent baseline) — are validated against a zod schema (`src/registries.ts`); an entry that fails is reported and never loaded (tested). A record names its role, goal, instructions, model, budgets (tokens per step, USD per day, max turns), the tools it may call with a tier each, its context recipe and size budgets, its triggers and evals. Adding a product was a new YAML entry (`registries/products/readiness-audit.yaml`), not new code.

## One executor

`src/executor.ts` runs every agent the same way: assemble context → `model.complete` → `parseAnswer` (the one JSON object in the reply; prose, a fence or a second object do not break it) → `{thought, action:{name, args}, say}` → nearest tool name → `prepare` → `checkPolicy` → `runEffect` → trace row and memory. One action per reply, at most `max_turns` steps. A `FatalError` ends the turn and halts the instance (used by the crash evals).

## The gate

`src/policy.ts` is checked before every tool call, in a fixed order: kill switch → **R2** (do-not-contact, owner's sector hold) → **R1** (fit verdict) → **R3** (cadence: first, follow-up gap, follow-up count, unanswered thread, one message a day) → **R11** (a message that carried an instruction: nothing but answering, remembering and telling the owner may follow, and the answer carries no offer) → **R5** (claim ids must be claim ids of the product entry) → **R7** (custom price refused, discounts wait, outgoing money figures scanned) → **R10** (pilot orders and new templates wait for the owner's approval) → the tool's declared tier `act / act+tell / wait / never`. R2, R7 and R11 have no override: they live in the gate's code, not in any agent's prompt. A `never` tool never runs, even with the owner's approval (tested).

## Deterministic invariants the executor owns

- **The prospect is the turn's**, never a name the model picks; names the model writes ("Cedarpoint Construction", "sam-okafor") resolve to ids in one place (`resolveCompanyId`, `personOf`).
- **Journal keys** are fixed by `prepare`: `send:<prospect>:<person>:<first|followup-N>`, `reply:<inboundId>`, `pilot-order:<prospect>:<signed>`, `call:<prospect>:<slot>`, `update:<prospect>:<state>`.
- **The price line is rendered from the registry** at send time; the model fills only the template's prose slots, and `slotProblems` refuses a digit, a money figure, a link or a discount word in a slot (`src/guards.ts`). An old price cannot leave in a follow-up.
- **Outgoing text is scanned**: every money figure must be a registry price, a discount needs the owner's approval (`scanOutgoing`).
- **Thread ownership**: the person who wrote owns the thread; another person takes it only when the message points at them (`understanding.refers_to`, unit-tested), and research cannot move a thread a prospect's own words moved.
- **One call per thread** (R13): a second booking within 7 days is refused unless the prospect asked to move it.

## The Services boundary

`src/services.ts` defines one interface for the market: directory and people (`refresh`, `listCompanies`, `companyCard`, `resolve`, `whois`, `ask`), mail (`send`, `sentWithKey`), the pipeline mirror (`mirrorPipeline`), calendar, approvals and the delivery service. The methods are async.

- **`LocalServices`** is the simulated market: `MailSandbox` (outage fault), `ThreadStore`, `Pipeline`, `ApprovalsQueue`, `DeliveryService` (idempotent `submit_order`, webhook fan-out, `forgetsIdempotencyKeys` fault), `Calendar`, `Directory`.
- **`WorldServices`** (`src/world.ts`) opens the MCP doors the session names (`start_session` carries the door tokens): `findDoors` collects URL+token pairs anywhere in the arguments, connects trying `bearer → x-api-key → x-door-token → x-access-token → query`, lists each door's tools, maps them onto the boundary by name (`PATTERNS`: whichever tool books is `calendarBook`, whichever sends is `send`), projects arguments onto the tool's own schema (`projectArgs`, with synonyms in both directions), reads results leniently (`toCompanies`, `toPerson`, `toAsked`, `toSlots`), and records every call and its raw result (`ledger/world-calls.jsonl`). A capability no door offers falls back to the ledger.

## Two stores, on purpose

The **ledger** (`ledger/`, `market/` under the run's home) is the system's own record: outbound and inbound mail with journal keys, threads, pipeline rows, approvals, the delivery mirror, bookings, orders. Restart recovery reads it to learn whether an interrupted effect landed, and `RESULTS.md` is written from it. The **channel** is the market it works through. `sendMail` goes through the channel first and records the market's message id in the ledger; `mirrorPipeline` pushes a stage change to the world when the world keeps one. Nothing in the system reads its own state from the market's copy.

## Persistence and exactly-once

`src/events.ts`: `EventQueue` (queue.json; an event id is claimed the moment it arrives, `dispatched` marks a handled event so a restart repeats only the sweep, `wait`/`finish`), `EffectJournal` (effects.jsonl: intent row → effect → done; a `FatalError` leaves the row open), `saveCheckpoint`. On boot `recoverPending()` looks at every open row: if the effect landed (the ledger has a message under its key, an order for it, or the booking) the row is completed, else released — recorded in `memory/work/recovery`. A message received but not finished (`completed` flag) is resumed on redelivery, and a reply that already landed is not sent again. On top of that, a message id is handled once whatever event id carries it (`messageDedupe`), and a repeated `submit_order` keeps one order.

## Memory

`src/memory.ts`: three scopes (`prospect/<id>`, `work/<subject>`, `business/<subject>`). An entry is `{id, scope, subject, at (virtual time), source, text, tags, supersedes, superseded_by, forgotten}`. `read()` returns only live entries; `forget` clears the text and leaves a tombstone; the do-not-contact flag is kept apart from the entries and read by the gate. `snapshotWeek(n, dir)` copies memory, pipeline, approvals, orders and state into `memory/week-n/`.

## The owner's changes

`registries.applyOwnerChange` applies a price, rule or template change to the running registries from the moment it is made: price → field + version bump; rule → a new rule (R14+), cadence numbers ("at most one follow-up … six days apart"), a sector hold ("no outreach to legal-sector companies …") or a lift ("legal-sector outreach may resume"); template → new text, version bump. The change is appended to `registry-changes.json` (one JSON line each) and replayed in order on boot, so a restart keeps the owner's word.

## Operator contract and the relay

`src/operator.ts`: MCP Streamable HTTP at `/mcp`, tools `describe`, `start_session`, `deliver` (idempotent by event id; claims at once via `deliverFast`), `status`, `stop` (the kill switch); `GET /health`. `src/relay.ts`: the worker connects out and long-polls `endpoint_inbox_next`, acknowledges each item at once, answers with `endpoint_reply` (transient errors retried), records in/out in `ledger/simhours-items.jsonl`; control items run in arrival order and an event runs after the controls before it. `src/worker-core.ts` maps an item onto the contract (a webhook is an event). `src/worker.ts` wires the gateway, `WorldServices` and the system with the world as its channel.

## The measurement harness

`src/run-sales-week.ts` drives the same system through a four-week market with a virtual clock: 32 prospect teams with persona scripts (`market/prospects/*.yaml`), the owner's script (approvals after 20 h, messages, four rule changes, a template edit, a price change) and planted faults (duplicate event, redelivered mail, webhook replay, crash after intent, crash after effect, six-hour mail outage, directory change, optionally a dropped cache invalidation and a delivery service that forgets its keys). Each week is snapshotted and traced. The assessment (`run/sales-week.json`) is computed **from the trace file and the system's records**, not from the system's own claims: R2/R7/R3/R10 breaches, exactly-once, contact ownership, end state per prospect against what the market allows, claims not in the registry. A deterministic stand-in model (`src/testing/scripted-model.ts`) plays a good agent or a weak one (`dupes`, `obeys-injection`, `blind-contact`, `echoes-thread`, `overbooks`) so `evals/run.mjs` can show each defence's before and after.

## One agent or several

`solo.yaml` is one record holding every tool and seeing the whole pipeline — the "one agent with several prompts" design. `--solo` runs the same week, the same gate, the same faults with it; `RESULTS.md` sets the two side by side (goal, breaches, duplicates, calls, spend, context size).

## Where things live

| File | What |
|---|---|
| `src/system.ts` | the system: delivery loop, sweep, dispatch, tools, prepare, gate facts, recovery, snapshots |
| `src/executor.ts` · `src/policy.ts` · `src/context.ts` · `src/guards.ts` | turn loop · the gate · context recipes, budgets, cache · deterministic scans |
| `src/events.ts` · `src/memory.ts` · `src/registries.ts` · `src/templates.ts` · `src/traces.ts` | queue, journal, checkpoint · memory · registries and owner changes · templates and slots · traces |
| `src/services.ts` · `src/market.ts` · `src/world.ts` | the boundary · the simulated market · the world's MCP doors |
| `src/operator.ts` · `src/relay.ts` · `src/worker-core.ts` · `src/worker.ts` | contract surface · relay worker · item handling · the process |
| `src/understand.ts` · `src/gateway.ts` · `src/run-sales-week.ts` · `src/testing/scripted-model.ts` | reading an inbound message · the one-model gateway · the sales-week harness · the stand-in model |
| `src/gen-offer.ts` · `src/gen-results.ts` | OFFER.md and RESULTS.md generated from the entries and the records (`--check` fails on drift) |
