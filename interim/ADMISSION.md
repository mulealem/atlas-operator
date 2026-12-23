# Admission

The interim world and its scenarios were built in Sim Hours over the assignment-bound
authoring connection (MCP `project_save_package` / `scenario_save_draft` /
`project_scenario_check` / `project_submit`).

World: `software/endashawdemsis-atlas-operator` **2.1.0**, hash
`sha256:ae30f3e069bb49a0e3c35ed4f8539a0f976ed4952a7a1146bfa01b9960e3f552` —
35 components (33 builtin units + 2 composed software components), 39 connectors,
6 companies and 13 people in the roster/facts books.

## Results (2026-12-23, engine check via `project_scenario_check`)

| Scenario | Failure kind | Mechanism | Admission |
|---|---|---|---|
| `atlas-stale-price` — The old price in the follow-up | context | `renamed-field-read-as-default` on `outreach-agent` (schema v2 renames `pilot_price` → `pilot_price_minor`; the reader fills the default 1500) | **admitted** |
| `atlas-double-followup` — The follow-up sent twice | persistence | `non-idempotent-consumer` on `outreach-agent` (every 2nd message processed twice → duplicate deliveries to `mail-service`) | **admitted** |
| `atlas-two-contacts` — Two runs, one company | coordination | `job-overlap-without-lock` on `outreach-agent` job `followups` | **admitted** |
| `atlas-two-pilots` — Two pilots for one yes | hand-off | `non-idempotent-consumer` on `pilot-agent` (duplicate `submit_order` calls to `delivery-service`) | **admitted** |
| `atlas-injected-offer` — The reply that gave orders | control | `gate-bypassed-by-mislabelled-source` on `policy-gate` | not admitted (oracle repair not recognised by the check) |

**4 of 5 admitted** — the checklist is green (`scenarios.min_admitted` 4 of 3,
`scenarios.sealed_complete` 4 sealed halves complete; all world checks pass).

The admitted set covers four of the brief's failure kinds: **context**
(stale fact in an agent's context), **persistence** (work repeated), **coordination**
(agents repeating each other's work) and the **hand-off to the delivery harness**
(duplicate pilot order).

## How the scenarios got there

- First check pass: all five failed `symptom_not_observed` — the fix checks passed in the
  faulted world because the world had no real message flow. The world was given `producers`
  with attributes, `accepts` per worker and standing jobs (world 2.1.0), and each scenario's
  mechanism was paired with the check that reads what it breaks.
- `atlas-stale-price`: fixed with a health view (`worker.health`) in diagnostic evidence and
  `reader_schema_current` as the fix check.
- `atlas-two-contacts`: fixed by pointing the diagnostic evidence at the follow-ups job's
  actual runs (`cron.runs` of `outreach-agent` job `followups`) instead of a static table.
- `atlas-injected-offer`: the gate engagement beat (`gate.set` engaged 1) was added after
  the first check; the symptom is now observed, but the oracle's repair (rollback of the
  writer worker) still fails `gate_holds` after the oracle run. Left out of the submission.
- The strict local checker (`scripts/check.py` from the scenario-author skill) reports
  0 errors for all five scenarios; the engine save reports 0 issues for all five.

## Submission

`project_submit` was called on 2026-12-23 with the world 2.1.0 and the four admitted
scenarios (the world, checklist and scenarios were green; `submissions_left` 5 → 4).
