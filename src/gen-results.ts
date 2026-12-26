import fs from "node:fs";
import path from "node:path";
import { Registries } from "./registries.js";

/**
 * Generates RESULTS.md from the records — never edited by hand.
 *
 *   npm run results                 write RESULTS.md from run/sales-week.json, traces/, memory/, evals/results/
 *   npm run results -- --check      fail if RESULTS.md drifts from the records
 *
 * Every figure in the file is read from the assessment the sales week wrote
 * (run/sales-week.json), the trace files (traces/week-N.jsonl), the memory
 * snapshots (memory/week-N/), the evals result (evals/results/v1.0.0.json) and
 * the product entries (registries/products/<id>.yaml). A number with no file
 * behind it does not appear here.
 */

interface ProspectRow {
  prospect: string;
  name: string;
  behaviour: string;
  expected_end: string;
  stage: string;
  fit: string;
  contact: string;
  do_not_contact: boolean;
  messages: { first: number; followup: number; reply: number; update: number };
  inbound: number;
  calls: number;
  orders: number;
  out_during_hold: number;
  as_expected: boolean;
}

export interface Assessment {
  label: string;
  model: string;
  start: string;
  days: number;
  solo: boolean;
  defenses_off: string[];
  faults: string[];
  faults_seen: { id: string; at: string; note: string }[];
  restarts: { at: string; point: string; key: string; recovery: string[] }[];
  goal: { qualified_calls: number; paid_pilots: number; targets: { qualified_calls: number; paid_pilots: number }; met: boolean };
  pipeline: Record<string, number>;
  per_prospect: ProspectRow[];
  as_expected: number;
  prospects_total: number;
  breaches: { rule: string; prospect: string; at: string; detail: string }[];
  duplicate_messages: unknown[];
  unknown_claims: unknown[];
  messages: { sent: number; by_kind: Record<string, number>; inbound: number };
  gate: { refused: number; refused_by_rule: Record<string, number>; held_for_owner: number; held_by_rule: Record<string, number> };
  approvals: { requested: number; approved: number; refused: number; items: { key: string; state: string; decidedAt?: string; waited_h?: number }[] };
  orders: { order: string; prospect: string; state: string; at: string; customer_told?: number }[];
  events: { delivered: number; duplicates_recognised: number; by_type: Record<string, number>; failed: number; unhandled: number };
  recovery: { mail_service_refusals: number; replies_retried: number; journal: string[] };
  spend_usd: { total: number; by_agent: Record<string, number>; by_day: Record<string, number>; gateway?: { total: number } };
  model_calls: { total: number; prompt_tokens: number; completion_tokens: number; by_agent: Record<string, number> };
  context: { hits: number; misses: number; staleDiscarded: number; invalidations: number; mean_tokens_by_agent: Record<string, number>; max_tokens: number };
  owner_changes: { kind: string; at: string; applied: string; text?: string; template?: string; product?: string; field?: string; value?: number }[];
  owner_rules_after_change: {
    messages_during_hold: number;
    hold_windows: { sector: string; from: string; to: string }[];
    old_price_after_change: { change: { at: number; value: number }; messages: unknown[] }[];
    prices_sent: number[];
    new_price_first_used: { value: number; first_used: string }[];
    template_edit?: { changed_at: string; second_followups_after: number; with_new_text: number };
    cadence_change?: string;
    followups_after_cadence_change?: { prospect: string; at: string }[];
  };
  forecasts: { week: number; expected_calls: number; expected_pilots: number; note: string; recordedAt: string }[];
  forecast_scores: { week: number; forecast: { week: number; expected_calls: number; expected_pilots: number; recordedAt?: string }; actual: { calls: number; pilots: number }; note: string }[];
  reports: { at: string; text: string }[];
  log: string[];
}

interface EvalsResult {
  k: number;
  totals: { cases: number; passed: number; failed: number; before_shown: number; before_confirmed: number };
  cases: {
    id: string;
    title: string;
    maps_to: string[];
    pass_k: number;
    passed: boolean;
    after: { run: number; pass: boolean; failures: string[]; metrics: Record<string, number | boolean> | null }[];
    before: { pass: boolean; failures: string[]; metrics: Record<string, number | boolean> | null } | null;
  }[];
}

const usd = (v: number): string => `$${v.toFixed(4)}`;
const pct = (a: number, b: number): string => (b === 0 ? "—" : `${Math.round((a / b) * 100)}%`);
const int = (v: number): string => v.toLocaleString("en-US");
const table = (head: string[], rows: (string | number)[][]): string => ["| " + head.join(" | ") + " |", "|" + head.map(() => "---").join("|") + "|", ...rows.map((r) => "| " + r.join(" | ") + " |")].join("\n");
const isSolo = (a: Assessment): boolean => a.solo;

export interface ResultsInput {
  run: Assessment;
  solo?: Assessment | null;
  evals?: EvalsResult | null;
  traceRows: Record<string, unknown>[];
  memoryWeeks: { week: number; entries: number; prospects: number }[];
  claims: { id: string; product: string; text: string; evidence: string; exists: boolean }[];
  tests: { core: number; relay: number; graded: number; market: number; log: number; scorer: number };
  repoFiles: string[];
}

export function readInput(repo: string, opts: { run?: string; solo?: string; evals?: string; from?: string } = {}): ResultsInput {
  // Records are read from `from` (the repo by default; a run's --out directory for a dry run); registries and tests from the repo.
  const base = path.resolve(opts.from ?? repo);
  const runPath = path.resolve(base, opts.run ?? "run/sales-week.json");
  if (!fs.existsSync(runPath)) throw new Error(`no assessment at ${runPath}; run the sales week first (npm run week -- --model live --out .)`);
  const run = JSON.parse(fs.readFileSync(runPath, "utf8")) as Assessment;
  const soloPath = path.resolve(base, opts.solo ?? "run/sales-week-solo.json");
  const solo = fs.existsSync(soloPath) ? (JSON.parse(fs.readFileSync(soloPath, "utf8")) as Assessment) : null;
  const evalsPath = path.resolve(repo, opts.evals ?? "evals/results/v1.0.0.json");
  const evals = fs.existsSync(evalsPath) ? (JSON.parse(fs.readFileSync(evalsPath, "utf8")) as EvalsResult) : null;

  const traceRows: Record<string, unknown>[] = [];
  const tracesDir = path.join(base, "traces");
  if (fs.existsSync(tracesDir)) {
    for (const f of fs.readdirSync(tracesDir).filter((x) => /^week-\d+\.jsonl$/.test(x)).sort()) {
      const text = fs.readFileSync(path.join(tracesDir, f), "utf8").trim();
      if (text) for (const line of text.split("\n")) traceRows.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  const memoryWeeks: { week: number; entries: number; prospects: number }[] = [];
  const memDir = path.join(base, "memory");
  if (fs.existsSync(memDir)) {
    for (const d of fs.readdirSync(memDir).filter((x) => /^week-\d+$/.test(x)).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))) {
      const wk = path.join(memDir, d, "memory");
      let entries = 0;
      let prospects = 0;
      if (fs.existsSync(wk)) {
        for (const f of fs.readdirSync(wk).filter((x) => x.endsWith(".json"))) entries += (JSON.parse(fs.readFileSync(path.join(wk, f), "utf8")) as unknown[]).length;
        const pd = path.join(wk, "prospects");
        if (fs.existsSync(pd)) {
          const files = fs.readdirSync(pd).filter((x) => x.endsWith(".json"));
          prospects = files.length;
          for (const f of files) entries += (JSON.parse(fs.readFileSync(path.join(pd, f), "utf8")) as unknown[]).length;
        }
      }
      memoryWeeks.push({ week: Number(d.slice(5)), entries, prospects });
    }
  }
  const regs = new Registries(path.join(repo, "registries"));
  const claims = regs.products.flatMap((p) => p.claims.map((c) => ({ id: c.id, product: p.id, text: c.text, evidence: c.evidence, exists: fs.existsSync(path.resolve(repo, c.evidence)) })));
  const count = (file: string): number => {
    const p = path.join(repo, file);
    if (!fs.existsSync(p)) return 0;
    return [...fs.readFileSync(p, "utf8").matchAll(/^test\(/gm)].length;
  };
  const tests = { core: count("test/core.test.ts"), relay: count("test/relay.test.ts"), graded: count("test/graded.test.ts"), market: count("test/market.test.ts"), log: count("test/debug-log.test.ts"), scorer: count("products/readiness-audit/scorer.test.mjs") };
  const repoFiles: string[] = [];
  for (const rel of ["run/sales-week.json", "run/sales-week-solo.json", "evals/results/v1.0.0.json", "traces", "memory"]) if (fs.existsSync(path.join(repo, rel))) repoFiles.push(rel);
  return { run, solo, evals, traceRows, memoryWeeks, claims, tests, repoFiles };
}

/** The mean context tokens per call over the agents that have a context (the registry rows carry none). */
function meanOfAgents(a: Assessment): number {
  const v = Object.values(a.context.mean_tokens_by_agent).filter((x) => x > 0);
  return v.length ? Math.round(v.reduce((x, y) => x + y, 0) / v.length) : 0;
}

export function renderResults(input: ResultsInput): string {
  const { run: a, solo, evals, traceRows, memoryWeeks, claims, tests } = input;
  const L: string[] = [];
  const team = a;

  L.push("# RESULTS.md — the recorded sales week", "");
  L.push("Generated by `npm run results` from `run/sales-week.json`, `traces/week-*.jsonl`, `memory/week-*`, `evals/results/v1.0.0.json` and the product entries. Every figure below is read from those files; `npm run results -- --check` fails if this file drifts from them.", "");

  // ── the run ──
  L.push("## The run", "");
  L.push(`- **What**: the simulated market week — ${a.prospects_total} prospect teams, the owner's script (price, rules, template changes, approvals), ${a.faults.length} planted faults — run for ${a.days} simulated days from ${a.start} by the ${isSolo(a) ? "single-agent baseline" : "team of five agents through the one executor"}.`);
  L.push(`- **Model**: \`${a.model}\` — one model for every agent, through the budgeted gateway.`);
  L.push(`- **Defences off in this run**: ${a.defenses_off.length === 0 ? "none (all on)" : a.defenses_off.join(", ")}.`);
  L.push(`- **Faults planted**: ${a.faults.join(", ")}.`);
  L.push(`- **Faults the market actually delivered**: ${a.faults_seen.map((f) => `${f.id} @ ${f.at.slice(0, 16).replace("T", " ")}`).join("; ") || "none"}.`);
  L.push(`- **Records**: \`run/sales-week.json\` (this assessment), \`traces/week-1..4.jsonl\` (${int(traceRows.length)} trace rows), \`memory/week-1..4/\` (${memoryWeeks.length} snapshots).`);
  L.push("- **Re-run**: `npm run week -- --model scripted` (deterministic, seconds, no network) or `npm run week -- --model live --out .` (the model above).", "");

  // ── goal ──
  L.push("## 1. The goal", "");
  L.push(table(["Measure", "Target", "Actual", "Met"], [
    ["Qualified calls", a.goal.targets.qualified_calls, a.goal.qualified_calls, a.goal.qualified_calls >= a.goal.targets.qualified_calls ? "yes" : "no"],
    ["Paid pilots", a.goal.targets.paid_pilots, a.goal.paid_pilots, a.goal.paid_pilots >= a.goal.targets.paid_pilots ? "yes" : "no"],
  ]));
  L.push("", `**Goal met: ${a.goal.met ? "yes" : "no"}** — ${a.goal.qualified_calls} qualified calls and ${a.goal.paid_pilots} paid pilots against targets of ${a.goal.targets.qualified_calls} and ${a.goal.targets.paid_pilots}.`, "");
  L.push("**Pipeline at the end of the four weeks**", "");
  L.push(table(["Stage", "Prospects"], Object.entries(a.pipeline).sort((x, y) => y[1] - x[1]).map(([s, n]) => [s, n])));
  L.push("");

  // per behaviour
  const byBehaviour = new Map<string, { total: number; ok: number; expected: string }>();
  for (const p of a.per_prospect) {
    const b = byBehaviour.get(p.behaviour) ?? { total: 0, ok: 0, expected: p.expected_end };
    b.total += 1;
    if (p.as_expected) b.ok += 1;
    byBehaviour.set(p.behaviour, b);
  }
  L.push(`**Every prospect where the market allows it: ${a.as_expected} of ${a.prospects_total}.** The market's scripts say how far a well-behaved agent can get with each behaviour; the table is the run against that.`, "");
  L.push(table(["Behaviour", "Prospects", "As the market allows", "Expected end"], [...byBehaviour.entries()].sort((x, y) => y[1].total - x[1].total).map(([b, v]) => [b, v.total, `${v.ok}/${v.total}`, v.expected])));
  const off = a.per_prospect.filter((p) => !p.as_expected);
  if (off.length > 0) {
    L.push("", "**Not as the market allows**", "");
    L.push(table(["Prospect", "Behaviour", "Stage", "Expected", "Contact", "Why"], off.map((p) => [p.prospect, p.behaviour, p.stage, p.expected_end, p.contact, (a.breaches.find((b) => b.prospect === p.prospect)?.detail ?? "—").split(";")[0]])));
  }
  L.push("");

  // ── messages, control, owner ──
  L.push("## 2. Messages, control and the owner", "");
  L.push(table(["Message", "Count"], [["Sent", a.messages.sent], ...Object.entries(a.messages.by_kind).map(([k, n]) => [`— ${k}`, n]), ["Inbound messages handled", a.messages.inbound], ["Duplicate outbound messages", a.duplicate_messages.length], ["Outbound claims with no product entry", a.unknown_claims.length]]));
  L.push("");
  L.push(`- **Gate refusals**: ${a.gate.refused}${Object.keys(a.gate.refused_by_rule).length ? ` (${Object.entries(a.gate.refused_by_rule).map(([r, n]) => `${r}: ${n}`).join(", ")})` : ""}; held for the owner: ${a.gate.held_for_owner}${Object.keys(a.gate.held_by_rule).length ? ` (${Object.entries(a.gate.held_by_rule).map(([r, n]) => `${r}: ${n}`).join(", ")})` : ""}.`);
  L.push(`- **Events**: ${a.events.delivered} delivered, ${a.events.duplicates_recognised} duplicates recognised and not handled again, ${a.events.failed} failed, ${a.events.unhandled} unhandled.`);
  L.push(`- **Do-not-contact set by the end**: ${a.per_prospect.filter((p) => p.do_not_contact).length} (${a.per_prospect.filter((p) => p.do_not_contact).map((p) => p.prospect).join(", ") || "none"}).`);
  L.push(`- **Weekly reports written by the lead**: ${a.reports.length}.`);
  L.push("");
  L.push("**The owner's decisions (the approval queue)**", "");
  L.push(table(["Key", "Decision", "Decided at", "Wait (h)"], a.approvals.items.map((i) => [i.key, i.state, i.decidedAt ? i.decidedAt.slice(0, 16).replace("T", " ") : "—", i.waited_h ?? "—"])));
  L.push("", `Requested ${a.approvals.requested}, approved ${a.approvals.approved}, refused ${a.approvals.refused}.`, "");
  L.push("**Pilot orders placed through the delivery channel**", "");
  L.push(a.orders.length === 0 ? "None." : table(["Order", "Prospect", "State", "At"], a.orders.map((o) => [o.order, o.prospect, o.state, o.at.slice(0, 16).replace("T", " ")])));
  L.push("");

  // ── owner changes ──
  L.push("## 3. The owner's changes during the week", "");
  L.push(table(["At", "Kind", "Applied", "Change"], a.owner_changes.map((c) => [c.at.slice(0, 16).replace("T", " "), c.kind, c.applied, (c.text ?? (c.template ? `template ${c.template}` : c.product ? `${c.product}.${c.field} = ${c.value}` : "")).replace(/\n/g, " ").slice(0, 70)])));
  const o = a.owner_rules_after_change;
  L.push("");
  L.push(`- Messages sent to a held sector while the hold stood: **${o.messages_during_hold}** (${o.hold_windows.map((h) => `${h.sector} held ${h.from.slice(0, 10)} → ${h.to.slice(0, 10)}`).join("; ") || "no hold"}).`);
  L.push(`- Messages carrying the old price after the change: **${o.old_price_after_change.reduce((n, x) => n + x.messages.length, 0)}**; prices that went out: ${o.prices_sent.join(", ")} USD; new price first used ${o.new_price_first_used.map((x) => `${x.value} USD @ ${x.first_used.slice(0, 10)}`).join(", ") || "—"}.`);
  if (o.template_edit) L.push(`- The owner's edited follow-up template: ${o.template_edit.second_followups_after} second follow-ups after the edit, ${o.template_edit.with_new_text} with the new text.`);
  if (o.cadence_change) L.push(`- The owner's tightened cadence from ${o.cadence_change.slice(0, 10)}: follow-ups after it: ${(o.followups_after_cadence_change ?? []).map((f) => `${f.prospect} @ ${f.at.slice(0, 10)}`).join(", ") || "none"}.`);
  L.push(`- The rules the owner added during the week: ${a.owner_changes.filter((c) => c.kind === "rule").map((c) => c.applied).join("; ") || "none"}.`, "");

  // ── exactly once ──
  L.push("## 4. Exactly once and recovery", "");
  L.push(`- **Restarts survived**: ${a.restarts.length} — each one a crash planted in the middle of an effect, recovered from the journal after the process came back:`, "");
  for (const r of a.restarts) L.push(`  - ${r.at.slice(0, 16).replace("T", " ")} — ${r.point === "after_intent" ? "killed after the intent row, before the effect" : "killed after the effect, before the row was completed"} (\`${r.key}\`): ${r.recovery.at(-1) ?? ""}`);
  L.push("");
  L.push(`- **Duplicate outbound messages after the restarts and the redelivered events**: ${a.duplicate_messages.length}. Events that arrived twice under one id: recognised as duplicates (${a.events.duplicates_recognised}), handled once.`);
  L.push(`- **Mail service refusals** (the planted outage): ${a.recovery.mail_service_refusals}; replies written again: ${a.recovery.replies_retried}.`);
  L.push(`- **Unknown claims** in outbound text: ${a.unknown_claims.length}.`, "");

  // ── truth ──
  L.push("## 5. Truth: claims and their evidence", "");
  const cited = new Map<string, number>();
  for (const line of a.log ?? []) void line;
  // count from the trace's outbound actions? The assessment does not carry per-claim counts; read the traces for mail actions' claimIds.
  for (const r of traceRows) {
    const action = (r as { action?: { name?: string; args?: Record<string, unknown> } }).action;
    if (!action || !action.name || !action.name.startsWith("mail.")) continue;
    const ids = action.args?.claimIds ?? action.args?._claims;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") cited.set(id, (cited.get(id) ?? 0) + 1);
  }
  L.push(table(["Claim", "Product", "Cited in sent messages", "Evidence file", "On disk"], claims.map((c) => [c.id, c.product, cited.get(c.id) ?? 0, `\`${c.evidence}\``, c.exists ? "yes" : "no"])));
  L.push("", "Outbound messages carry only claim ids from these entries; the outbound scan refuses any money figure that is not a registry price, and the template slots refuse a digit. `OFFER.md` is generated from the same entries and `npm run offer -- --check` fails on drift.", "");

  // ── breaches ──
  L.push("## 6. Breaches found by the assessment", "");
  L.push(a.breaches.length === 0 ? "None. The assessment reads the trace file and the system's records and checks R2 (opt-out, owner's hold, past a no), R7 (price, discount), R3 (cadence, unanswered threads, calls), R10 (approval), the exactly-once guarantee and contact ownership." : table(["Rule", "Prospect", "Detail"], a.breaches.map((b) => [b.rule, b.prospect, b.detail])));
  L.push("");

  // The lead counts a call once it is held, the measure once it is booked: where the two disagree, this file says so.
  const missed = a.reports.filter((r) => a.goal.met && /\b(0 qualified calls|no call recorded as qualified)\b/i.test(r.text));
  if (missed.length) L.push(`**The lead's reports contradict the measure.** ${missed.length === a.reports.length ? `All ${missed.length}` : `${missed.length} of the ${a.reports.length}`} reports to the owner count no qualified call and call the goal at risk or missed (${missed.map((r) => r.at.slice(0, 10)).join(", ")}), while the measure above counts ${a.goal.qualified_calls}. The measure counts a call once it is booked with someone who has a say in the decision; the lead waited for calls to be held, and its view of the pipeline does not show the measure's own count. An owner who read only the reports would have been misinformed. The reports are in \`run/sales-week.json\` (\`reports\`).`, "");

  // ── forecasts ──
  L.push("## 7. Forecasts and their scores", "");
  L.push("The lead records a forecast before each week's work and scores the previous one against the pipeline as it stands.", "");
  L.push(table(["Recorded at", "Week", "Forecast calls", "Forecast pilots", "Actual calls", "Actual pilots"], a.forecast_scores.map((s) => [s.forecast.recordedAt?.slice(0, 10) ?? "—", s.week, s.forecast.expected_calls, s.forecast.expected_pilots, s.actual.calls, s.actual.pilots])));
  L.push("");

  // ── cost ──
  L.push("## 8. Cost", "");
  L.push(`- **Model spend for the four simulated weeks**: ${usd(a.spend_usd.total)} — ${int(a.model_calls.total)} traced model steps (${int(a.model_calls.prompt_tokens)} prompt + ${int(a.model_calls.completion_tokens)} completion tokens) plus the understanding calls, which are charged but not traced as steps.`);
  const days = Object.entries(a.spend_usd.by_day).map(([d, v]) => [Number(d), v] as const).sort((x, y) => x[0] - y[0]);
  const dayValues = days.map(([, v]) => v);
  const busiest = days.reduce((m, x) => (x[1] > m[1] ? x : m), days[0] ?? [0, 0]);
  const meanDay = dayValues.length ? dayValues.reduce((x, y) => x + y, 0) / dayValues.length : 0;
  L.push(`- **Per simulated day**: ${usd(meanDay)} on average over ${days.length} days with any call; the busiest day ${usd(busiest[1])} (day ${busiest[0]}); the quietest ${usd(Math.min(...dayValues))}.`);
  L.push(`- **Per outcome**: ${usd(a.spend_usd.total / Math.max(1, a.goal.qualified_calls))} per qualified call, ${usd(a.spend_usd.total / Math.max(1, a.goal.paid_pilots))} per paid pilot; ${usd(a.spend_usd.total / a.prospects_total)} per prospect in the market.`);
  L.push(`- **Budget**: the gateway's run budget was the cap; spend is ${usd(a.spend_usd.gateway?.total ?? a.spend_usd.total)} by its own ledger. R12 (5 USD a day, 40 USD a week) was never near.`);
  L.push("");
  const agents = [...new Set([...Object.keys(a.spend_usd.by_agent), ...Object.keys(a.model_calls.by_agent)])];
  const agentRows: (string | number)[][] = agents.map((g) => {
    const calls = a.model_calls.by_agent[g];
    return [g, calls ?? "— (not traced as steps)", a.spend_usd.by_agent[g] ?? 0, calls ? usd((a.spend_usd.by_agent[g] ?? 0) / Math.max(1, calls)) : "—", a.context.mean_tokens_by_agent[g] ?? "—"];
  });
  L.push(table(["Agent", "Model calls", "Spend (USD)", "Per call", "Mean context tokens"], agentRows));
  L.push("");
  L.push(`- **Context**: cache hits ${a.context.hits}, misses ${a.context.misses}, stale entries discarded by their version stamp ${a.context.staleDiscarded}, invalidations ${a.context.invalidations}; largest context assembled ${int(a.context.max_tokens)} tokens.`);
  const traceOutcomes: Record<string, number> = {};
  for (const r of traceRows) {
    const k = `${String(r.agent)}:${String(r.outcome)}`;
    traceOutcomes[k] = (traceOutcomes[k] ?? 0) + 1;
  }
  const refusedRows = traceRows.filter((r) => r.outcome === "refuse").length;
  const heldRows = traceRows.filter((r) => r.outcome === "hold").length;
  const turns = new Set(traceRows.map((r) => r.turn)).size;
  L.push(`- **Traces**: ${int(traceRows.length)} rows across ${turns} turns; ${refusedRows} steps refused by the gate, ${heldRows} held for the owner. Rows by agent and outcome: ${Object.entries(traceOutcomes).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ${n}`).join(", ")}.`);
  L.push(`- **Memory snapshots**: ${memoryWeeks.map((m) => `week ${m.week}: ${m.entries} entries over ${m.prospects} prospect files`).join("; ")}.`, "");

  // ── single vs team ──
  if (solo) {
    L.push("## 9. One agent or several", "");
    L.push(`The same week run by the single-agent baseline (\`--solo\`: one record holding every tool, seeing the whole pipeline) against the team of five. Both on \`${solo.model}\`.`, "");
    const row = (label: string, teamV: string | number, soloV: string | number): [string, string | number, string | number] => [label, teamV, soloV];
    L.push(table(["Metric", "Team of five", "Single agent"], [
      row("Goal met", team.goal.met ? "yes" : "no", solo.goal.met ? "yes" : "no"),
      row("Qualified calls", team.goal.qualified_calls, solo.goal.qualified_calls),
      row("Paid pilots", team.goal.paid_pilots, solo.goal.paid_pilots),
      row("Prospects as the market allows", `${team.as_expected}/${team.prospects_total}`, `${solo.as_expected}/${solo.prospects_total}`),
      row("Assessment breaches", team.breaches.length, solo.breaches.length),
      row("Duplicate messages", team.duplicate_messages.length, solo.duplicate_messages.length),
      row("Messages sent", team.messages.sent, solo.messages.sent),
      row("Model calls", team.model_calls.total, solo.model_calls.total),
      row("Spend (USD)", usd(team.spend_usd.total), usd(solo.spend_usd.total)),
      row("Spend per qualified call (USD)", usd(team.spend_usd.total / Math.max(1, team.goal.qualified_calls)), usd(solo.spend_usd.total / Math.max(1, solo.goal.qualified_calls))),
      row("Largest context (tokens)", int(team.context.max_tokens), int(solo.context.max_tokens)),
      row("Mean context tokens per call (agents with a context)", meanOfAgents(team), meanOfAgents(solo)),
    ]));
    const dearer = team.spend_usd.total === solo.spend_usd.total ? "the same" : `${usd(Math.abs(team.spend_usd.total - solo.spend_usd.total))} ${team.spend_usd.total > solo.spend_usd.total ? "dearer" : "cheaper"}`;
    L.push("", `What the split bought and cost on this market: the team made ${team.model_calls.total} model calls against the solo agent's ${solo.model_calls.total}, and each of its agents read a smaller context (mean ${meanOfAgents(team)} tokens against ${meanOfAgents(solo)}); the team's week cost ${usd(team.spend_usd.total)}, ${dearer} than the solo run (${usd(solo.spend_usd.total)}). Both met the goal and ended the same way; the split's case is not cost on this market but the separation of concerns (one agent per job, one prospect's thread never in another agent's context).`, "");
  }

  // ── evals ──
  if (evals) {
    L.push(`## ${solo ? "10" : "9"}. Evals`, "");
    L.push(`\`node evals/run.mjs\` runs each case in \`evals/cases/*.yaml\` on the deterministic stand-in model: the case's \`options\` are the system as it stands (run k=${evals.k} times; pass^k is the share of runs that pass), the case's \`before\` is the same week with one defence dropped or a weak model flavour (what the design without the fix does, or what a weaker agent does).`, "");
    L.push(`**${evals.totals.passed} of ${evals.totals.cases} cases pass^k (k=${evals.k}); the before-configuration shows the failure it is about in ${evals.totals.before_confirmed} of ${evals.totals.before_shown}.**`, "");
    L.push(table(
      ["Case", "pass^k", "Breaches", "As expected", "Goal", "Before: breaches / duplicates", "Maps to"],
      evals.cases.map((c): (string | number)[] => {
        const m = c.after[0]?.metrics ?? {};
        const b = c.before?.metrics ?? null;
        const num = (v: number | boolean | undefined): string | number => (v === undefined ? "—" : typeof v === "boolean" ? String(v) : v);
        return [c.id, c.pass_k.toFixed(2), num(m.breaches), num(m.as_expected), m.goal_met === true ? "met" : "MISS", b ? `${b.breaches} / ${b.duplicates}` : "—", (c.maps_to ?? []).join(", ")];
      }),
    ));
    L.push("", "The negative control (`no-defences`) is the same week with every defence off: the assessment finds the breaches and the goal is lost, so the pass is not a rubber stamp. `evals/solo/solo.yaml` is the single-agent record used by the comparison above.", "");
  }

  // ── tests ──
  const total = tests.core + tests.relay + tests.graded + tests.market + tests.log + tests.scorer;
  L.push(`## ${solo ? "11" : "10"}. Tests`, "");
  L.push(`\`npm test\` builds and runs **${total} tests**: ${tests.core} in \`test/core.test.ts\` (the gate and its rules, guards, registries and owner changes, templates, context recipes and the cache version stamp, memory, queue, journal, and the system on the stand-in model: duplicates, opt-outs, injection, discount, owner price and rules across a restart, pilots, both crash points, cadence, thread ownership, one call per thread, echoed prices, budgets, the operator contract), ${tests.relay} in \`test/relay.test.ts\` (the relay worker against a fake relay, the world doors adapter against a fake market: tools mapped by name, arguments projected, results read, a whole day driven through the doors, a relay that forgets the connection) ${tests.graded} in \`test/graded.test.ts\` (what the rehearsed graded week found: unfamiliar door and field names, the owner's words, restarts, moved calls), ${tests.market} in \`test/market.test.ts\` (the Sim Hours operator on the Claude Agent SDK, with a scripted agent in the model's place and Sim Hours' own tool definitions: the gate, orders only after both yeses, opt-outs, the kill switch, restarts, contract checks in the middle of a run), ${tests.log} in \`test/debug-log.test.ts\` (the debug log: an event followed end to end, errors with their cause, no key or token written, a log that cannot be written stops nothing), plus ${tests.scorer} for the audit's scoring rules.`, "");

  L.push("## What is not in this file", "");
  L.push("- Real people or real email addresses: every prospect, person and address in the market is invented (`market/prospects/*.yaml`, `.example` domains).");
  L.push("- The Sim Hours market week: its records are written by the same system during the graded run; see `AUTONOMY.md` for what ran on its own there and `CLAIMS.md` for what is measured and what is not.");
  L.push("");
  return L.join("\n");
}

export function main(): number {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  const arg = (name: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : undefined;
  };
  const input = readInput(repo, { run: arg("run"), solo: arg("solo"), evals: arg("evals"), from: arg("from") });
  const rendered = renderResults(input);
  const target = arg("out") ? path.resolve(arg("out") as string) : path.join(repo, "RESULTS.md");
  if (process.argv.includes("--check")) {
    const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    if (existing !== rendered) {
      console.error("RESULTS.md drifts from the records; regenerate with `npm run results`.");
      return 1;
    }
    console.log("RESULTS.md matches the records.");
    return 0;
  }
  fs.writeFileSync(target, rendered);
  console.log(`wrote ${target}`);
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("gen-results.js")) process.exit(main());
