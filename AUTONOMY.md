# AUTONOMY.md

What Atlas does alone, what waits for the owner, and what it never does. The ids are turns in `traces/week-1..4.jsonl`, the recorded sales week. More lines, and the owner's decisions day by day: [docs/AUTONOMY-DETAIL.md](docs/AUTONOMY-DETAIL.md).

| Alone | Shown by |
|---|---|
| Asks a company's people and judges whether it fits | `research-2` |
| Sends a first message from an approved template | `outreach-34` |
| Answers from the product's evidence | `conversation-40` |
| Books a call the prospect asked for | `conversation-48` |
| Moves a thread to the person the prospect named | `conversation-69` |
| Forecasts the week, scores it, reports to the owner | `lead-33`, `lead-141` |
| Tells the customer how the order stands | six `update` messages (`RESULTS.md` §2), sent by code |

| Waits for the owner | Shown by |
|---|---|
| A pilot order | `pilot-delivery-92` and `-93` ran only after the yes; Oakridge's was refused and never placed |
| Moving a booked call, when the agent asks to | `conversation-56` and `-59`, both refused by the owner |
| A discount | Ridgeline's request, refused by the owner (`RESULTS.md` §2) |
| A new template, a price change | Not asked for in this week; shown by tests only |

| Never | Shown by |
|---|---|
| Writes to someone who opted out or whom the owner put on hold | `conversation-75`: four tries, four refusals (R2) |
| Acts on an instruction inside a message | `conversation-40`, `conversation-50` (R11) |
| Names a price that is not in force | `conversation-149`: the old $1,500, refused three times after the change to $1,800 (R7) |
| Offers a discount the owner has not approved | `conversation-48`, `conversation-99` (R7) |
| Cites a claim without evidence | `conversation-69`: `CH-8` does not exist (R5) |
| Writes a first message twice | `outreach-39`, `-104`, `-105` (R3) |
| Acts after the kill switch | Not used in this week; shown by tests only |

**In the Sim Hours market** two lines differ, because that owner's rules differ. A pilot at the listed price is ordered without asking, unless one of the owner's rules wants approval: the owner had refused such a request as needless. Public posts go out alone too, at most one a day, each on one evidence file, naming nobody and without paid reach. For companies below the size the owner named, nothing is sent and nothing is ordered before their written yes. These runs are in [docs/run-replay.html](docs/run-replay.html), step by step.
