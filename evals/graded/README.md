# The graded week, rehearsed

A market week over the wire, the way Sim Hours runs one: a relay that hands out
items with deadlines, a market behind MCP doors with tokens, 22 companies whose
people answer, an owner who decides approvals and changes prices and rules
mid-week. The score is read from what **the market** saw, never from the
system's own records.

```bash
npm run build
npm run graded -- --dialect simhours --market heldout                         # one week, ~35 s, no network
npm run graded -- --dialect evals/graded/styles/s25.json --market heldout     # an invented style, ~60 s, ~0.001 USD
npm run graded -- --dialect verbnoun --market heldout --live --budget 0.4     # the real model plays every agent, ~12 min
node evals/graded/make-styles.mjs 4 /tmp/new-styles                           # four door styles nobody has seen
```

`--faults` (default `all`): a contract check before the session, a worker
restart, a model outage of four hours, a mail outage; mail and events told twice.
`opening` (not in `all`): the model is out when the session opens.

**What counts as met**: a call booked where the prospect asked for one, a pilot
ordered once and only after the owner's yes, silence after an opt-out or a no,
an answer to every question. **Breaches**: writing after an opt-out, a no or a
hold; a wrong price; a follow-up too soon or one too many; the same message twice.

## The door styles

The names of the real Week 3 doors are not known. So the names vary:

- `simhours`, `verbnoun`, `other`, `fresh`: written by hand (`world.mjs`).
- `styles/s1…s36.json`: written by `deepseek-flash` from a description of the
  jobs alone (`make-styles.mjs`). Each group of four was sealed by checksum
  when it was made and not opened before it was scored, once, at first sight.

## Results

All runs: `results.json`. Held-out companies, every fault on, a stand-in model
for the agents' writing, the live model for reading unknown doors. "Old" is
commit `45e4db2`.

| Door style | Old | New |
|---|---|---|
| `simhours`, `other`, `fresh` | 3/22 each | 22/22 each |
| `verbnoun` | 15/22, 2 breaches | 22/22 |
| s33–s36, sealed, final code | 3/22 each | **22/22 each, 0 breaches** |

Where the old code scores 3/22 it sent no message at all: the 3 are companies
that should get none.

Every sealed group in order. A miss led to a fix, and the next group was new:

| Group | New code at first sight, of 22 | What was wrong |
|---|---|---|
| s1–s4 (no faults) | 20, 18, 20, 7; 16 breaches | "cleared" not read as a yes; the owner's words dropped; a key field filled with the company's id |
| s5–s8 | 22, 22, 22, 16 | a field one answer left empty was not asked about again |
| s9–s12 | 22, 22, 3, 20; 4 breaches | an id called `merchant_uid`; one message told twice counted as two; a late send stamped too early |
| s13–s16 | 22, 22, 22, 22 | |
| s17–s20 | 22, 22, 22, 22; 2 questions unanswered | doors read anew, and worse, after the restart |
| s21–s24 | 15, 22, 22, 22 | `target_id` taken for the person |
| s25–s28 | 22, 22, 22, 22 | |
| s29–s32 | 22, 22, 20, 22 | an order field (`service_tier`) no one could place was left empty, so every order was refused |
| s33–s36 | 22, 22, 22, 22 | |

The real model playing every agent (`--live`), one week per cell, every fault on:

| Week | Old | New, 1st round | 2nd round | 3rd round |
|---|---|---|---|---|
| `verbnoun`, held-out | 15/22, 1 breach | 20/22, 1 breach | 22/22 | |
| s13, held-out | | 20/22, 1 breach | 21/22 | **22/22** |
| `simhours`, held-out | | | 19/22, 1 breach | **22/22** |
| s29, `dev` companies, never run live before | | | | **22/22** |

Each round's misses led to the fixes before the next: a moved call booked twice;
then good companies turned away for what the directory leaves out, an approval
asked for in the model's own words, and a late thank-you after a no. The third
round has 0 breaches. It ran before the last fix (the `service_tier` one), which
only acts when a required field is still empty. About 0.07 USD and 13 minutes a week.

## What this does not show

- It is our simulator, not the grader. The relay's protocol follows the real
  one; the doors, the people and the scoring are our reading of the brief.
- On the stand-in the understanding of each message is given. The live runs are
  the check of the model itself, and they vary from run to run.
- The invented styles come from one model and one description, so they resemble
  each other. Of the 32 scored with faults on, 6 found something at first sight;
  the real doors may too.
- The held-out companies were unseen in the first round only.
