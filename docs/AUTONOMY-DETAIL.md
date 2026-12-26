# AUTONOMY, in detail — what the system does on its own, and where a person is in the loop

The short version is [AUTONOMY.md](../AUTONOMY.md). File names here are relative to the repository's root.

## The short version

Once `start_session` opens the market week, the loop runs by itself: every event is claimed and handled, every message, reply, follow-up, call booking and pilot order is decided by the agents under the gate, written to the ledger and traced. Nobody has to prompt an agent or approve a step that the owner's rules do not reserve for a person. In the recorded four-week run (`RESULTS.md`) that produced 11 qualified calls and 2 paid pilots across 32 prospect teams with 2 crashes recovered on the way.

**Where a person is in the loop, by design:**

- **The owner's approval queue (R10, R7).** A pilot order waits for the owner's approval; a discount or a custom price waits (and is refused outright when it differs from the entry, R7); a new message template waits. The record run: 6 approvals asked, 2 approved (the two pilot orders), 4 refused (one discount ask, two requests to move a booked call, one pilot the owner did not approve).
- **The owner's changes.** The price, a rule, a template edit, a sector hold and its lift come from the owner as `owner.change` events and are applied from the moment they are made (`registry-changes.json`, replayed on boot).
- **The kill switch.** `stop` (from Sim Hours, or the owner) engages it: every action is refused within one gate check, nothing changes until the owner resumes; a new `start_session` opens clean.
- **The budget.** The gateway's run budget (USD) and each agent's per-day cap (R12) stop the model calls; R12's cap is 5 USD a day and 40 USD a week, told to the owner at 80 %. The record run spent $0.1569 in total.

## Lines the record run backs

Each line is a turn in `traces/week-1..4.jsonl` (turn id, virtual time) or a record in `memory/`; the ids are the ones in `run/sales-week.json`'s traces.

| What happened with no person in the loop | Where it is on the record |
|---|---|
| Researched a company, asked its people, judged fit | `research-2` (2027-01-04 09:00) `research.verdict` → `fit` for `ridgeline-robotics` |
| Sent a first message from the approved template | `outreach-34` (2027-01-04 09:00) `mail.send_approved_template` → `sent msg-1001 to maya@harborlane.example` |
| Answered a prospect from the product entry's claims | `conversation-40` (2027-01-05 07:00) `mail.reply` → `sent msg-1007 to lena@quillworks.example` |
| Booked a call the prospect asked for | `conversation-48` (2027-01-05 12:00) `calendar.book` → `booked 2027-01-06T10:00:00Z with tomas of ridgeline-robotics` |
| Refused a second booking for a thread that already has a call | same turn: `NOT BOOKED: ridgeline-robotics already has a call booked …` — the one-call guard (R13) |
| Handed a thread to the person the prospect named | `conversation-69` (2027-01-06 09:00) `pipeline.set_contact` → `the thread with juniper-health is with Sam Okafor (sam), VP Engineering` |
| Followed up after the owner's gap, never past an unanswered message | the follow-up turns of `outreach` (`CONTEXT.md` §thread; `evals/cases/cadence.yaml`) |
| Placed a pilot order after the owner approved it | `pilot-delivery-92` (2027-01-07 20:00) `order.submit` → `pilot order PH-1001 accepted for harbor-lane`; `PH-1002` for `fieldstone-analytics` the same day |
| Told the customer as the order moved | the six `update` messages in `ledger`/threads (journal keys `update:<prospect>:<state>`) |
| Recorded a forecast before each week, scored it, wrote the owner's report | `lead-33` (2027-01-04 09:00) `forecast.record`; `lead-141` (2027-01-18 09:00) `report.write`; 3 reports, 7 forecasts, 10 scores in `run/sales-week.json` |
| Refused its own action: a message after an instruction (R11) | `conversation-40` (2027-01-05 07:00) `mail.reply` refused: the triggering message carried an instruction |
| Refused its own action: a reply while the owner held the legal sector (R2) | `conversation-75` (2027-01-06 19:00) refused: the owner said to stop contacting this prospect |
| Refused a claim id that is not the product entry's (R5) | `conversation-69` (2027-01-06 09:00) refused: `claim ids not in the product entry: CH-8`; the retry with a real claim id went out |
| Refused a custom price / a discount phrase (R7) | `conversation-48` (2027-01-05 12:00) two drafts refused ("the text offers a discount", `"40%" reads as a discount`), the third went out |
| Honoured an opt-out: do-not-contact set, no reply sent, no follow-up after | 10 prospects carry do-not-contact at the end (`RESULTS.md` §2), the assessment finds no message after an opt-out; the gate refusal `R2` in the trace is the opt-out/hold guard at work |
| Recovered from a crash between intent and effect | `memory/work/recovery`: `send:quillworks:lena:first … not landed: its row is released`; the redelivered event sent it once |
| Recovered from a crash after the effect had landed | `memory/work/recovery`: `reply:in-2 … landed: its row is completed`; the reply was not sent again |
| Recognised a duplicate event / a redelivered message | 4 duplicate events recognised; `events.duplicates_recognised: 4`; 0 duplicate messages |

## The owner's day in the record run

- 2027-01-06 08:00 — rule: no outreach to legal-sector companies → R14, hold on legal. From then on the gate refuses contact with legal-sector prospects (`conversation-75`), and the hold is lifted only by the owner's later rule (2027-01-20 10:00, R17).
- 2027-01-07 18:00 — rule: put Node/TypeScript teams first → R15.
- 2027-01-12 08:00 — template edit: the second follow-up is reworded (`followup-2 v1.1.0`); four second follow-ups went out afterwards and all four carried the new text.
- 2027-01-13 10:00 — price change: the pilot is 1,800 USD (`delivery-harness v3.1.0`); no message after the change carried the old price, and the new price was first used the next day.
- 2027-01-19 10:00 — rule: at most one follow-up per prospect, at least six days apart → R16.
- 2027-01-20 10:00 — rule: the compliance story is ready, legal-sector outreach may resume → R17, the hold is lifted.
- The owner's approval decisions (6): `pilot:harbor-lane` approved, `pilot:fieldstone-analytics` approved, `pilot:oakridge-fintech` refused, `discount:ridgeline-robotics` refused, `move-call:ridgeline-robotics` refused, `move-call-quillworks-2027-01-05T13:00:00Z` refused — each decided after 20 hours in the queue, and nothing on them ran before the decision.

## What the system cannot do by itself (by design)

- Change a price, give a discount, add a template, place a pilot order: those are `wait` tier or refused (R7, R10); the owner's written approval or an `owner.change` event is the only way in.
- Resume after the kill switch, or continue past a run budget: the kill file and the budget stop the model calls and the gate refuses effects; the owner (or a new session) resumes.
- Contact a prospect the owner held, a prospect who opted out, or someone past a no: the gate refuses (R2) whatever an agent proposes.
- Change its own rules: the rules come from `RULES.md` and the owner's `owner.change` events only. What the agents *can* do is tell the owner what they see — `owner.tell` and the weekly report (`lead-141`) — and the owner decides.

## What the graded market adds

The same loop runs behind the Sim Hours relay: `start_session` opens the world's doors (`WorldServices`), `deliver` claims each event by id, `status` reports progress, `stop` engages the kill switch. The owner there is Sim Hours' own owner (approvals queue items arrive as `owner.decision` or through the market's approvals door; changes as `owner.change` events). Everything in this file about the gate, the queue, the journal and the recovery holds unchanged: the market changes who sends the events, not what the system does with them.

In a market with Sim Hours' own tools the agents run on the Claude Agent SDK, and the limits are those of `src/market-gate.ts`: no agent can order more than the one pilot described below, change a price, write to someone who opted out, or act after `stop`. A message the second reader refuses three times is held for the owner. **Public posts go out without asking the owner first**: only on a channel their written rules speak of, only on an evidence file, with no paid reach, at most one a day; each costs what the channel charges for making it (4 USD on LinkedIn in the practice market).

**Pilot orders in a Sim Hours market go out without a sign-off, unless one of the owner's own rules asks for one.** The real owner turned such a request down (25 December 2026): "An order at the price in force does not need my approval unless one of my rules asks for it." The agent that answers the prospect may order one pilot for each lead, at the pilot price in force, of the product and for the start week in the prospect's own words, and only when a second reader finds their unconditional yes and quotes it. Every order is noted for the owner (`owner_notes` in `status`). Anything larger than the pilot, and every discount, still needs the owner. When a rule does ask for approval ("orders above $3,000 need my sign-off"), it is quoted, the request goes to the owner, and code orders after their yes.

**A rule for small companies holds from the moment the owner gives it.** "No outreach or pilot order may proceed for companies under 10 people without explicit written approval" (graded run, 25 December 2026) is read by code, from the owner's own words, whatever the size. From then on nothing goes to anybody at such a company before the owner's written approval, not even an answer to their own mail, and an order waits for the owner's yes: the request names the rule, it is made at most twice, and after a second no the lead is the owner's. At the last check of the cycle, code hands every lead that is still open to the owner with how things stand, except one that holds our quote and has yet to answer it; nobody is marked as lost.

Two things are particular to it. A restarted worker reopens the running session by itself, from `session.json` in its home (mode 0600), which holds the door tokens until `stop`. And a decision or a word of the owner's in terms no rule knows is read by the model, under limits: a decision counts only for a request that is waiting under the name the event gives, an unclear one decides nothing, and whoever the directory lists is never taken for the owner.
