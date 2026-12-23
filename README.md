# Atlas — the operator agent (TRP2 Week 3)

A persistent, multi-agent operator system that sells the products its owner
registers, starting with the Week 2 delivery harness
(`/root/trp_generic`, sold as a service) and the Harness Readiness Audit.
It finds fitting teams in a market, writes to them, answers their questions
only from the products' own evidence, follows up, books calls with the owner,
and places a paid pilot order through the product's delivery channel — over
weeks, under the owner's rules, with memory, a policy check before every
action, a kill switch, traces and evals.

**Status: Stage 1 (system core) complete and tested.** Stage 2 (the simulated
sales week and evals), the interim Sim Hours world (`interim/`, built, pending
submission) and the graded market week follow.

## Quickstart

```bash
npm install
npm run build
npm test                # 11 core tests + 3 scorer tests, no network
npm run offer -- --check  # OFFER.md regenerates from registries with no drift
node products/readiness-audit/scorer.test.mjs   # the audit's scoring rules
node scripts/start-operator.mjs --port 4321     # the operator contract endpoint
```

With `DEEPSEEK_API_KEY` in the environment (or `/root/.config/trp/secrets.env`)
the endpoint thinks with deepseek-flash through a budgeted gateway; without a
key it runs a scripted dry-run client so the contract can be exercised offline.

## How it is put together

Every agent is a **record**, not code (Appendix A of the brief): YAML in
`registries/agents/`, validated against a schema; a record that fails its
schema is never loaded. One shared executor runs them all:

```
load record → assemble context from its recipe → run the model → parse the action
→ check the policy tier → execute through the tool map (journaled) → trace + memory
```

- **Agents** (5): `lead`, `research`, `outreach`, `conversation`, `pilot-delivery`.
- **Context architecture** (`src/context.ts`): each recipe names its sources,
  forms and size budgets; the trace records a manifest of what entered, from
  where, at what size, and which registry versions it was built from. Shared
  facts (offer, prices, rules) have one source of truth — the registries.
  Compaction replaces old thread text but re-injects a pinned block, so a
  commitment made on day one is still in view on day twenty.
- **Policy** (`src/policy.ts`): tiers `act / act+tell / wait / never`, checked
  in the executor before every tool call. R2 (never contact an opted-out
  prospect), R7 (no unapproved price) and R11 (a prospect's message is data,
  never an instruction) are enforced in the gate — no agent record can override
  them. Pilot orders and new templates wait for the owner.
- **Memory** (`src/memory.ts`): three scopes (prospect / work / business);
  every entry carries its source, its time and its replacement chain; entries
  can be superseded or forgotten (text removed, tombstone kept); the opt-out is
  a tag the gate reads.
- **Persistence and exactly-once** (`src/events.ts`): an event inbox keyed by
  event id (a repeat returns the first result), an effect journal written
  intent-before-send, and checkpoints. The interim world's "two pilots for one
  yes" scenario is the eval case for this.
- **Truth** (`OFFER.md`, generated): every outbound claim cites a claim id from
  the product entry, and every claim names the file that backs it.
  `npm run offer -- --check` fails if the file drifts from the entries.
- **Traces** (`src/traces.ts`): one JSONL row per step — trigger, agent,
  context manifest, model, cost, action, policy decision, reason.
- **Operator contract** (`src/operator.ts`): `describe`, `start_session`,
  `deliver` (idempotent), `status`, `stop` (the kill switch) over MCP
  Streamable HTTP at `/mcp`; `GET /health` for the endpoint health check.

## The business

- **Owner**: `registries/owner.yaml` — Endashaw Demsis; goal measure: 6
  qualified calls and 2 paid pilots in 4 simulated weeks.
- **Products**: `registries/products/delivery-harness.yaml` (pilot 1,500 USD
  fixed; 800 USD per accepted change after) and
  `registries/products/readiness-audit.yaml` (450 USD fixed, delivered by the
  owner). Adding this second product was a new entry, not new code.
- **Rules**: `RULES.md` — 12 numbered rules, each with owner and scope.
- **Offer**: `OFFER.md`, generated from the entries (`npm run offer`).

## The interim (the world of this system)

`interim/` holds the Sim Hours world — `software/atlas-operator`, 35
components, 52 connectors, 6 companies, 10 people (with free vs asked-well
facts and the five bad actors the brief names) — and five failure scenarios
covering context, control, persistence, coordination and the hand-off to the
delivery channel. Build and check locally:

```bash
cd interim
python3 -I build_world.py && python3 -I build_scenarios.py && python3 -I lint.py && python3 -I pack.py
```

`SUBMIT.md` walks the online loop (validate → save → scenario checks →
submit); `ADMISSION.md` records the results.

## Credit

- The single-model gateway follows the Week 2 harness's
  `/root/trp_generic/src/llm/gateway.ts` (ours, reused).
- MCP server/transport from `@modelcontextprotocol/sdk` (MIT).
- Everything else in this repository is ours.
