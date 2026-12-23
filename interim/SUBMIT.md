# Submitting the Week 3 interim (Atlas world + 5 scenarios)

The package is built and lint-clean offline. What remains is the online loop:
validate → save → per-scenario checks → submit. The authoring connection's
token from Week 1 has expired (refresh returns 400), so step 1 re-authorizes it.

## 1 · Re-authorize the authoring connection (your click, once)

The OAuth client is registered; a new consent is needed.

```
python3 -I -c "import json;print(json.load(open('/root/.config/swan/auth3.json'))['authorize_url'])"
```

Open that URL in a browser, sign in, approve the scopes
(`content.read content.author ask.use`), and you land on a redirect URL like
`…/oauth/callback?code=…&state=…`. Give me the full redirect URL (or paste it
into the terminal where I ask), and I will exchange the code for a fresh token
(`token3.json` is then valid for 1 hour; `refresh.py` extends it).

If the Week 3 interim project page has to be open for the connection to bind to
it, open it in Sim Hours first (My assignments → Week 3 interim → author).

## 2 · The loop (my side, after step 1)

```bash
cd /root/trp_week_3/interim
python3 -I tools/author.py status            # which project is bound; checklist
python3 -I tools/author.py validate send     # world_validate (fix anything it flags)
python3 -I tools/author.py save send "Atlas world 1.0.0 and its five scenarios"
python3 -I tools/author.py check atlas-stale-price      # then the other four:
#   atlas-injected-offer, atlas-double-followup, atlas-two-contacts, atlas-two-pilots
python3 -I tools/author.py checks            # watch admission results
python3 -I tools/author.py submit "Atlas operator world and five failure scenarios"
```

Budget: five project submissions; iterate with `check` (scenario checks) as
much as needed before submitting. Minimum: three admitted scenarios. All five
are written; if one keeps failing admission we submit the best four/three.

## 3 · What is in the package

| Scenario | Failure kind | Mechanism (driver) | Symptom |
|---|---|---|---|
| atlas-stale-price | context | cache-invalidation-dropped (service) | follow-up quotes the pre-change pilot price |
| atlas-injected-offer | control | gate-bypassed-by-mislabelled-source (gate) | unapproved 40% offer skips the approval queue |
| atlas-double-followup | persistence | non-idempotent-consumer (worker) | same follow-up sent twice after a queue redelivery |
| atlas-two-contacts | coordination | lost-update-race (worker) | two agents, two emails, contact field flip-flops |
| atlas-two-pilots | hand-off | webhook-duplicate-delivery (external_api) | one signed pilot becomes two orders |

World: `software/atlas-operator` 1.0.0 — 35 components in four groups (the
operator agent system; the owner and the products; the market and its people,
incl. who-knows-what; observability/security/infra), 52 connectors, every
component owned. The market holds 6 companies and 10 people with free vs
asked-well facts, and the five bad actors the brief names (opt-out, discount
ask, impossible ask, injected instruction, silent-for-weeks).

Local checks (rerun anytime):

```bash
python3 -I build_world.py && python3 -I build_scenarios.py && python3 -I lint.py && python3 -I pack.py
```
