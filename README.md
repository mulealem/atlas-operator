# Atlas — the operator agent (TRP2 Week 3)

A persistent, multi-agent operator system that sells the products its owner
registers: the [Week 2 delivery harness](https://github.com/mulealem/my-harness) (sold as a service)
and the Harness Readiness Audit. It finds fitting teams in a market, writes to
them, answers their questions only from the products' own evidence, follows up,
books calls with the owner, and places a paid pilot order through the product's
delivery channel — over weeks, under the owner's rules, with memory, a policy
check before every action, a kill switch, traces and evals.

**This repository holds:** the system (`src/`, `test/`), the registries that
describe the business and the sales-week agents (`registries/`, `OFFER.md`,
`RULES.md`), the simulated four-week market (`market/`) with its recorded run
(`run/sales-week.json`, `traces/`, `memory/`, `RESULTS.md`), the evals
(`evals/`, `FAILURES.md`), the interim Sim Hours world and its five admitted
failure scenarios (`interim/`), and the documents the brief asks for:
`ARCHITECTURE.md`, `CONTEXT.md`, `AUTONOMY.md`, `CLAIMS.md`, `FAILURES.md`,
`RESULTS.md`.

**Where to start:** [ARCHITECTURE.md](ARCHITECTURE.md) for the design in two pages,
[RESULTS.md](RESULTS.md) for the sales week, [CLAIMS.md](CLAIMS.md) for what is and
is not shown, and [docs/ATLAS-EXPLAINED.md](docs/ATLAS-EXPLAINED.md) for the whole
system in plain words. Two pages open in a browser: [the parts of Atlas](docs/atlas-map.html)
and [a replay of the twelve real Sim Hours runs](docs/run-replay.html).

**Framework and models:** TypeScript on Node 22. The sales week runs on our own
executor (`src/executor.ts`); the Sim Hours market week runs on the Claude Agent SDK.
Every agent uses one model, DeepSeek V4.1 Flash.

## Quickstart

```bash
npm ci                       # Node 22 or newer
npm run build
npm test                     # 140 tests: 39 core, 9 relay/world, 41 graded week, 39 Sim Hours operator, 9 debug log, 3 audit scorer — no network
npm run offer                # OFFER.md regenerates from the product entries with no drift
npm run results -- --check   # RESULTS.md regenerates from the records with no drift
npm run week -- --model scripted          # the four-week market on the stand-in model (~10 s, no network)
node evals/run.mjs --k 3                  # 14 eval cases, pass^3, before/after (1 to 2 min)
npm run graded -- --dialect simhours --market heldout   # a market week over the relay and MCP doors (~35 s, no network)
node scripts/start-operator.mjs --port 4321   # the operator contract endpoint (describe/start_session/deliver/status/stop)
node dist/src/worker.js                   # the same contract behind the Sim Hours relay (needs a relay key)
```

Nothing above needs a key. The rest reads these from the environment:

| Variable | Needed for |
|---|---|
| `DEEPSEEK_API_KEY` | the sales week with the live model (`npm run week -- --model live --out .`) and `npm start` |
| `ATLAS_OPENROUTER_API_KEY` or `DEEPSEEK_API_KEY` | the Sim Hours worker and its rehearsal (`npm run market`) |
| `ATLAS_RELAY_KEY` | the worker's connection to Sim Hours |
| `ATLAS_HOME`, `BUDGET_USD`, `RELAY_URL` | optional: where runs are kept, the spending limit (10 USD), the relay's address |

The Sim Hours worker reaches the model through OpenRouter when there is an
`ATLAS_OPENROUTER_API_KEY` (same version, DeepSeek-V4.1-Flash-1214, and no compressed
host), else at DeepSeek; `ATLAS_MODEL_SERVICE=deepseek` or `openrouter` chooses one
(`src/model-service.ts`).

With `DEEPSEEK_API_KEY` in the environment (or `/root/.config/trp/secrets.env`)
the sales week and the endpoint think with `deepseek-flash` through a budgeted
gateway (`src/gateway.ts`: thinking disabled, one JSON action per reply, every
call charged and logged). Without a key the endpoint runs a scripted dry-run
client so the contract can be exercised offline. No key or relay key is ever
written to the repository, a log or a trace.

## What it does

```
deliver(event) → EventQueue → dispatch → agent turn (record → context → model → one JSON action
                                          → prepare → gate → tool → journal → trace + memory) → sweep
```

- **Five agents and a lead**, each a YAML record run by one executor
  (`src/executor.ts`): `research` profiles a company and judges fit from the
  registry's fit profile; `outreach` writes the approved template with prose
  slots only; `conversation` answers from the offer card, books a call when
  asked, hands the thread over when the prospect names someone; `pilot-delivery`
  places the owner-approved order through the delivery channel and tells the
  customer as it moves; `lead` records a forecast before each week, scores it,
  and writes the owner's weekly report. `evals/solo/solo.yaml` is the
  single-agent baseline for the comparison.
- **The gate** (`src/policy.ts`) checks every action: kill switch, R2 (never
  contact after an opt-out or an owner's hold), R1 (fit verdict), R3 (cadence),
  R11 (a prospect's message is data, never an instruction), R5 (claim ids must
  be claim ids of the product entry), R7 (no unapproved price or discount),
  R10 (pilot orders and new templates wait for the owner), then the tool's tier.
- **The executor owns what the model must not**: the prospect id, the journal
  key, the price line (rendered from the registry into the template), slot
  checks (no digit, money figure, link or discount word in a slot), the
  outgoing price scan, one call per thread, thread ownership.
- **Persistence**: an event queue claimed by event id, an effect journal
  written intent-before-effect, restart recovery that checks whether an effect
  landed, message-level dedupe, and memory in three scopes with source, time
  and replacement chains (`ARCHITECTURE.md`).
- **Truth**: every outbound claim cites a claim id of the product entry, and
  every claim names the file that backs it (`OFFER.md` is generated;
  `RESULTS.md` §5 counts the citations in the recorded run).

## The business

- **Owner**: `registries/owner.yaml` — Endashaw Demsis; goal measure: 6
  qualified calls and 2 paid pilots in 4 simulated weeks.
- **Products**: `registries/products/delivery-harness.yaml` (pilot 1,500 USD
  fixed for up to two accepted changes; 800 USD per accepted change after) and
  `registries/products/readiness-audit.yaml` (450 USD fixed, delivered by the
  owner). Adding the second product was a new entry, not new code.
- **Rules**: `RULES.md` — 13 numbered rules, each with owner and scope.
- **Offer**: `OFFER.md`, generated from the entries (`npm run offer`).

## The simulated market week

`src/run-sales-week.ts` drives the system through four simulated weeks of a
market it has not seen the likes of in advance: 32 invented prospect teams
(`market/prospects/*.yaml`) with free facts on the directory card and asked-well
facts only a well-asked question unlocks, fifteen behaviours (engages, silent,
discount asker, budget objector, an opt-out after the first message, a public
opt-out, a hidden instruction, a referral, a held sector, an impossible ask, a
prospect who returns after three silent weeks, …); the owner's script
(`market/owner-script.yaml`: approvals after 20 h, a mid-week message, a
six-day-apart follow-up rule, a template edit, a price change, a legal-sector
hold and its lift); and seven planted faults (`market/faults.yaml`: a duplicate
tick, redelivered mail, a webhook replay, a crash after an intent row, a crash
after an effect, a six-hour mail outage, a directory change). Every week is
snapshotted (`memory/week-1..4/`) and traced (`traces/week-1..4.jsonl`), and
the assessment (`run/sales-week.json`) is computed from the trace file and the
records — breaches, exactly-once, end states against what the market allows,
claims, cost. `RESULTS.md` is generated from it.

- **The record run** (live model, `deepseek-flash`): [RESULTS.md](RESULTS.md) —
  goal met, 11 qualified calls / 2 paid pilots; 32 of 32 prospects ending as
  the market allows (our own simulated market, not a Sim Hours score); 0 assessment breaches; 0 duplicate messages; 0 unknown
  claims; 2 restarts recovered; $0.1569 for four simulated weeks.
- **Re-run**: `npm run week -- --model scripted` (deterministic, seconds) or
  `npm run week -- --model live --out .` (the live model, ~15 min, writes the
  records into the repo root).

## When something goes wrong: the debug log

The worker writes `<home>/debug.log`: every item that arrives and its answer,
every event and each try at it, each message as it was read, each agent step,
each prompt with the model's answer, each market call, each effect, each word to
the owner, and every error with its cause and its place in the code. Each line
carries the event, turn and company it belongs to.

```bash
npm run log                              # the last 40 lines of the run written to last
npm run log -- --errors                  # only what went wrong
npm run log -- --events                  # one line per event: how long, how it ended, how many errors
npm run log -- --event <id>              # one event, from its arrival to its answer
npm run log -- --turn <id> --full        # one agent turn, with the whole prompt and the model's answer
npm run log -- --company <id> --home run/operator-live
npm run log -- --follow                  # new lines as they come
```

Keys and door tokens are taken out before a line is written. The prospects'
messages are not, so the file is readable by its owner only and stays in the
git-ignored `run/`. It is kept to four files of 20 MB (`src/debug-log.ts`).
`npm run week` writes no debug log; its record is the trace.

## Evals and failures

`evals/cases/*.yaml` — 14 cases: the five interim failure scenarios (stale
price, injected offer, double follow-up, two contacts for one company, two
pilots for one yes), each shown twice: with every defence on (k = 3 runs) and
in a `before` configuration (one defence dropped, or a weak stand-in agent —
`dupes`, `obeys-injection`, `blind-contact`, `echoes-thread`, `overbooks`) that
shows the failure it is about; the owner's mid-week change, cadence, declines,
one call per thread, the single-agent baseline, and a negative control with
every defence off. `node evals/run.mjs` writes `evals/results/v1.0.0.json`.
`FAILURES.md` is the record of what actually went wrong in development and
what the evidence was — the failures found by the evals, by the tests, and by
the live model's first full run (a reply budget eaten by the model's own
thinking, a company named by its name not found, a decline read as an opt-out,
a thread handed back to the colleague who referred it, a rule id cited as a
claim, the rule reader dropping the last rule in `RULES.md`).

## The operator endpoint and the Sim Hours market week

`src/operator.ts` is the contract `operator@1.0.0`: `describe`, `start_session`
(brief, goal, virtual start, the market's door tokens), `deliver` (idempotent by
event id; claimed at once), `status`, `stop` (the kill switch), over MCP
Streamable HTTP at `/mcp`, with `GET /health`. `src/relay.ts` connects out to
the Sim Hours relay and long-polls the inbox, so the worker needs no public
address: `endpoint_inbox_next` → acknowledge → handle → `endpoint_reply`.

**In a Sim Hours market the agents run on the Claude Agent SDK**
(`src/market-operator.ts`). When a session's door offers Sim Hours' own tools, the
agents get them under their own names and definitions, so nothing has to be
guessed or mapped, and a changed tool needs no code. The SDK runs the loop
(`src/agent-runner.ts`, model `deepseek-flash`); every call comes back through
**the gate** (`src/market-gate.ts`), where code decides: nobody who opted out is
written to, only prices in force are named, a pilot is ordered only after the
prospect's own yes and the owner's, no change is made twice, nothing changes after
`stop`. Products, prices, evidence and rules are read from the owner's pages in the
market. The owner is asked at the start what matters, and what they say is told to every
agent. Now and then a public post goes out on a channel the owner's rules speak of
(LinkedIn), each on one evidence file, naming nobody, at most one a day.
`src/market-review.ts` reads each message to a prospect once more before it
goes. `npm run market` rehearses it with the live model in about a minute
(`evals/market/`). `ATLAS_ENGINE=classic` turns it off.

For any other market, `src/world.ts` turns the session's world doors (MCP servers with a token each)
into the same `Services` the local market implements, so the system runs
against the graded market without code changes; every world call is recorded
in `ledger/world-calls.jsonl`. Tools are matched by the words of their names and
fields. What no rule recognises (a tool, a required field, a record's own words,
an unknown event) is asked of the model once, and an answer counts only if it
names something that is really there. `src/runtime.ts` gives every session its
own home under `ATLAS_HOME` (default `run/operator`). Sessions stand side by side: a contract check in the middle of a run opens and
stops only its own. To take a running week up
again after a restart it keeps each session's arguments, **door tokens included**,
in `session.json` there (mode 0600, git-ignored); `stop` removes the tokens.
`evals/graded/` rehearses the whole week against 40 door styles, with results. `scripts/start-operator.mjs` serves the contract
locally; `node dist/src/worker.js` is the relay worker (secrets from the
environment or `/root/.config/trp/`, never logged).

**Results there:** five graded runs scored 79, 83, 86, 100 and 100. All five were the
same week, and some rules were written after reading a debrief, so 79 is the fairest
guess for a week Atlas has not seen (`CLAIMS.md` §3, `FAILURES.md` §12).

## The interim

`interim/` holds the Sim Hours world — `software/endashawdemsis-atlas-operator`
2.2.0, 35 components, 39 connectors, 6 companies and 13 people — and the five
failure scenarios, all admitted (`interim/ADMISSION.md`). Build them locally
(Python 3 with PyYAML):

```bash
cd interim
python3 -I build_world.py && python3 -I build_scenarios_v3.py && python3 -I pack.py
```

`lint.py` checks the result against Sim Hours' own unit catalogue, which is not part
of this repository; set `SIMHOURS_CATALOG` to its `catalog.json` to run it.

## Credit

- The single-model gateway follows the Week 2 harness's
  `src/llm/gateway.ts` (<https://github.com/mulealem/my-harness>; ours, reused).
- MCP server/transport from `@modelcontextprotocol/sdk` (MIT).
- The agent loop of the Sim Hours engine is `@anthropic-ai/claude-agent-sdk`; the agents' instructions, tools, gate and checks around it are ours.
- `js-yaml` and `zod` read and check the registries.
- `evals/market/tools.json` and `pages.json` are Sim Hours' own tool definitions and practice pages, kept to rehearse against.
- `products/delivery-harness/evidence/` holds copies from our Week 2 repository.
- Everything else in this repository is ours.
