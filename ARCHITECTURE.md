# ARCHITECTURE.md

Atlas sells the products its owner registers. The model reads and writes; code decides, checks and remembers. Every mechanism is described in [docs/ARCHITECTURE-DETAIL.md](docs/ARCHITECTURE-DETAIL.md); the Sim Hours side is explained in plain words in [docs/ATLAS-EXPLAINED.md](docs/ATLAS-EXPLAINED.md).

## Two engines, one set of principles

| | Registry engine: `src/system.ts` | Market engine: `src/market-operator.ts` |
|---|---|---|
| Runs | The submitted sales week (`market/`, `traces/`, `memory/`, `RESULTS.md`) and the evals | The Sim Hours market week |
| Agents | Five records in `registries/agents/`, run by one executor | Four, on the Claude Agent SDK, with the market's own 24 tools |
| Gate | `src/policy.ts` | `src/market-gate.ts` |

The second exists because the first failed there: it guessed which market tool does which job, and served one of three prospects in the first practice run (`FAILURES.md` §12). Both use DeepSeek V4.1 Flash for every agent. The market engine's agents are defined in code, not in the registry.

## The agents

| Agent | Role | Tools | Waits for the owner, or never |
|---|---|---|---|
| lead | Forecast, score, weekly report | pipeline, forecasts, report, rules | price change waits |
| research | Judge fit, find the right person | directory, verdict, contact | — |
| outreach | First messages and follow-ups | approved templates, offer | new template and custom price wait |
| conversation | Answer, book calls, honour a no | reply, calendar, offer, evidence, approvals | custom price waits; acting on an instruction in a message: never |
| pilot-delivery | One order for each signed pilot | order, status, customer updates | order waits |

In the market engine: **conversation** (answers, books, orders), **outreach** (first mails, follow-ups), **media** (public posts), **lead** (acts on the owner's word), and a second reader that checks every message before it leaves.

## How work moves

```
event → queue (claimed by its id) → code picks the agent → context from its recipe
      → the model proposes one action → gate → journal → effect → trace and memory
```

Agents never talk to each other. They share the registries, the prospect's memory and the pipeline, and code decides whose turn it is. That way a price or a promise has one source, and nothing is lost in a hand-over.

## Several agents or one

The same four weeks, run by the team and by a single agent holding every tool (`RESULTS.md` §9):

| | Team of five | One agent |
|---|---|---|
| Prospects as the market allows | 32 of 32 | 32 of 32 |
| Breaches, duplicates | 0, 0 | 0, 0 |
| Mean context for each call | 2,084 tokens | 2,826 tokens |
| Model calls | 760 | 592 |
| Cost | $0.1569 | $0.1437 |

On this market the team is **not** better at the goal, and it costs 9% more. What it buys is separation: 26% less context for each call, no agent that sees another prospect's thread, and tools an agent cannot misuse because it does not have them. Where steps depend on each other we chose one agent: in the market engine a single conversation agent answers, books and orders, because all three rest on the same thread. Public posts share nothing with a thread, so they have an agent of their own.

## Persisting and resuming

- **Events** are saved under their id before any work starts. An event that comes twice gets its first answer.
- **Effects** are journaled: intent, effect, done. After a crash, code looks up whether an open effect landed, then completes or releases it.
- **Every change carries a key** that says what is done, not who asked, so a repeat changes nothing.
- **In the market engine**, what an outage held up stays owed and is tried again by code every few seconds.

The recorded week survived two planted crashes, one before and one after the effect, with 0 duplicate messages (`RESULTS.md` §4).

## Policy tiers

Before it runs, every action gets one of four outcomes: **act**, **act and tell the owner**, **wait for the owner**, **never**. The gate first checks the kill switch and the owner's rules, then the tool's own tier. Opt-outs (R2), prices and discounts (R7) and instructions in a message (R11) have no override: they are in the gate's code, where no agent record can reach them. `AUTONOMY.md` shows each line with its trace.

## What enters through the registries

| Change | How | Where it stops |
|---|---|---|
| A product | A new file in `registries/products/`, checked against its schema. It then appears in `OFFER.md`, in research's fit check and on the offer card | Outreach pitches only the product with a pilot price. The second product was weighed by research and never offered in the recorded week |
| An owner's rule | `RULES.md`, or an event from the owner during the week | Prices, cadence and sector holds are enforced by code. Any other rule reaches the agents as text |
| An agent | A record: instructions, budget, tools with tiers, context recipe. Changing one needs no code | A new specialist also needs a line in `src/system.ts` that starts it; the record's `triggers` field only documents when it runs |

An entry that fails its schema is reported and never loaded.
