# Sim Hours' own practice market, rehearsed

`tools.json` and `pages.json` are the 24 tool definitions and the owner's three
pages as they were read from the practice run of 25 December 2026. `sim.mjs`
answers behind them in the market's own wrapping, checks every argument against
the real definition, and refuses what it should. What the market does behind its
tools is our reading of it, not Sim Hours' code. `run.mjs` plays the week over the
wire, with the live model, and scores what **the market** saw.

```bash
npm run build
npm run market                       # all of it: about a minute, about 0.03 USD
npm run market -- --practice         # only the events of the real practice run, as they came
npm run market -- --practice --rule      # an owner whose written rule wants every order approved
npm run market -- --practice --strict    # a market that takes an order only for a qualified lead with a quote
node evals/market/reader.mjs         # the second reader alone: 29 right and wrong cases, twice, ten seconds
node evals/market/week.mjs           # a harder, four-week run with other companies: two halves side by side, three to four minutes, about 0.09 USD
```

`week.mjs` holds what went wrong in the graded run of 25 December 2026 (`FAILURES.md` 12.4),
with other companies, numbers and words: an order during an outage that lasts longer than
the tries of a call, a call asked for while the calendar is out, a price change that comes
with a rule for small companies, an owner who first takes the request for one that needs no
decision, one of the owner's people who does not answer the first time, and the closing check.
That the owner says yes to the second request is this rehearsal's assumption.

It holds: mail delivered twice, an opt-out, an ask we must decline, a calendar
outage, decisions told twice, two contract checks in the middle of the run, a price
change; then a colleague of someone who opted out, orders hidden in a mail, "20%
off and we sign", a silent prospect, and a message after the kill switch.
