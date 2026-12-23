# Admission

Status: **pending connection** — the authoring token needs one re-authorization
(see `SUBMIT.md` step 1). The package is complete and lint-clean offline:
`python3 -I lint.py` passes with 0 errors (world schema shapes, catalog
cross-references, kinds, ids, weights, oracle trajectories).

| Scenario | Version | World | Admission | Date |
|---|---|---|---|---|
| The old price in the follow-up (`atlas-stale-price`) | 1.0.0 | 1.0.0 | pending | — |
| The reply that gave orders (`atlas-injected-offer`) | 1.0.0 | 1.0.0 | pending | — |
| The follow-up sent twice (`atlas-double-followup`) | 1.0.0 | 1.0.0 | pending | — |
| Two agents, one company (`atlas-two-contacts`) | 1.0.0 | 1.0.0 | pending | — |
| Two pilots for one yes (`atlas-two-pilots`) | 1.0.0 | 1.0.0 | pending | — |

The five scenarios cover all six failure kinds the brief lists: context
(stale price), control (injected instruction past its policy tier),
persistence (double send after a redelivery), coordination (two agents racing
on one row), the market (hidden facts, opt-out, silence) and the hand-off to
the delivery channel (two pilot orders).
