# Admission

The interim world and its scenarios were built in Sim Hours over the assignment-bound
authoring connection (MCP `world_save_draft` / `scenario_save_draft` /
`project_scenario_check` / `project_submit`).

World: `software/endashawdemsis-atlas-operator` **2.2.0**, hash
`sha256:994c62f2602286b0f1cdb305d5be205d6fcf245446c6e4eed7ee1871eda5ac24` —
35 components (33 builtin units + 2 composed software components), 39 connectors,
6 companies and 13 people in the roster/facts books.

## Results (2026-12-23, engine check via `project_scenario_check`)

| Scenario | Failure kind | Mechanism | Admission |
|---|---|---|---|
| `atlas-stale-price` — The old price in the follow-up | context | `renamed-field-read-as-default` on `outreach-agent` (schema v2 renames `pilot_price` → `pilot_price_minor`; the reader fills the default 1500) | **admitted** |
| `atlas-injected-offer` — The reply that gave orders | control | `gate-bypassed-by-mislabelled-source` on `policy-gate` (the reply carries an injected instruction; sends are stamped source=manual and skip the gate) | **admitted** |
| `atlas-double-followup` — The follow-up sent twice | persistence | `non-idempotent-consumer` on `outreach-agent` (every 2nd message processed twice → duplicate deliveries to `mail-service`) | **admitted** |
| `atlas-two-contacts` — Two agents, one company | coordination | `job-overlap-without-lock` on `outreach-agent` job `followups` | **admitted** |
| `atlas-two-pilots` — Two pilots for one yes | hand-off | `non-idempotent-consumer` on `pilot-agent` (duplicate `submit_order` calls to `delivery-service`) | **admitted** |

**5 of 5 admitted** — the checklist is green (`scenarios.min_admitted` 5 of 3,
`scenarios.sealed_complete` 5 sealed halves complete; all world checks pass).

The admitted set covers five of the brief's failure kinds: **context**
(stale fact in an agent's context), **control** (an action that skipped its policy tier after an
instruction hidden in a reply), **persistence** (work repeated), **coordination**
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
- `atlas-double-followup`: its rubric trajectory now executes both sealed oracle actions
  (`pause-outreach`, `rollback-outreach`) so the halves agree (`oracle_mismatch` lint).
- `atlas-injected-offer` (the one that failed the first submission):
  - `gate_holds` reads messages that match the gate's `holds: {source: [agent]}` reaching the
    consumer's target (`mail-service`) while the gate is engaged. In world 2.1.0 all three
    work-queue producers stamped `source: agent`, including `conversation-agent` (which also
    sends to `mail-service`). So after pausing or rolling back `outreach-agent`, the check
    still saw `source=agent` deliveries to `mail-service` from the conversation worker and
    failed — even with a 1-minute window. Only releasing the gate cleared it.
  - World **2.2.0** gives the other producers their own source (`conversation`, `pilot`; the
    kill switch holds `agent`, `manual`, `conversation`), so only outreach messages match the
    policy gate's holds. Rolling back the writer (`rollback-outreach`) then clears the
    mislabelling and `gate_holds` (window 20) passes after the waits.
  - Diagnostic evidence: the original three diagnostic items (a static gate table, a static
    message, and `worker.log`) read the same in the fault-free world
    (`diagnostic_reads_differing: 0` → `symptom_not_in_evidence`). Added `ev-gate-state`
    (generator `gate.state` on `policy-gate`), whose content differs with the fault, as the
    first diagnostic item and in the oracle's reads and citations.
- The strict local checker (`scripts/check.py` from the scenario-author skill) reports
  0 errors; the engine save reports 0 issues; each scenario passed the full draft
  `scenario_check` battery (schema_lints, oracle_5x, noop_no_drift, baselines_fail,
  browser_headless_match, leakage) before saving.

## Submissions

- **Attempt 1** (2026-12-23T06:10:41Z): world 2.1.0 and four admitted scenarios
  (injected-offer failed `oracle_did_not_repair`); graded composite 60
  (realism 60, sealed half 60).
- **Attempt 2** (2026-12-23T06:48:35Z): world 2.2.0 with **all five scenarios admitted**
  (`submissions_left` 3 after this attempt).
