#!/usr/bin/env node
/**
 * The eval runner.
 *
 *   node evals/run.mjs [--k 3] [--only id,id] [--parallel 4] [--out evals/results/v1.0.0.json]
 *
 * Each case in evals/cases/*.yaml is one run of the simulated four-week sales
 * week on the deterministic stand-in model, in two configurations:
 *   - `options` (the system as it stands) — run k times; a case passes when
 *     every run's own assessment meets `expect`; pass^k = passes / k.
 *   - `before` (the same week with a defence dropped, or a weak model flavour)
 *     — run once; `expect_before` is what the design without the fix does, so
 *     the case shows the failure it is about, not only that the fix passes.
 *
 * The metrics come from the run's own assessment (run/sales-week.json), which
 * reads the trace file and the system's records: breaches, duplicates,
 * as-expected end states, the goal, restarts recovered, gate refusals, stale
 * contexts discarded, spend. Nothing here re-implements the checks.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import yaml from "js-yaml";

const repo = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
};
const k = Number(arg("k", "3"));
const only = arg("only", "").split(",").map((s) => s.trim()).filter(Boolean);
const parallel = Number(arg("parallel", "4"));
const outFile = path.resolve(arg("out", path.join(repo, "evals", "results", "v1.0.0.json")));
const runner = path.join(repo, "dist", "src", "run-sales-week.js");
const workRoot = path.join(repo, "run", "evals");

function argsFor(caseId, variant, o, home) {
  const args = ["--model", "scripted", "--label", `evals/${caseId}/${variant}`, "--home", home, "--out", path.join(home, "out")];
  if (o.flavour) args.push("--flavour", o.flavour);
  if (o.solo) args.push("--solo");
  if (o.stale) args.push("--stale-cache");
  if (o.naive) args.push("--naive-delivery");
  if (o.defences === "none") args.push("--defenses", "none");
  if (Array.isArray(o.drop) && o.drop.length > 0) args.push("--drop", o.drop.join(","));
  if (o.faults) args.push("--faults", o.faults);
  return args;
}

function run(caseId, variant, o, repeat) {
  return new Promise((resolve) => {
    const home = path.join(workRoot, caseId, `${variant}-${repeat}`);
    fs.rmSync(home, { recursive: true, force: true });
    const started = Date.now();
    execFile(process.execPath, [runner, ...argsFor(caseId, variant, o, home)], { cwd: repo, maxBuffer: 50 * 1024 * 1024 }, (error, _stdout, stderr) => {
      const file = path.join(home, "out", "run", "sales-week.json");
      if (error || !fs.existsSync(file)) {
        resolve({ ok: false, error: error?.message ?? "no assessment written", stderr: String(stderr).slice(-400), ms: Date.now() - started });
        return;
      }
      resolve({ ok: true, ms: Date.now() - started, metrics: metricsOf(JSON.parse(fs.readFileSync(file, "utf8"))) });
    });
  });
}

function metricsOf(a) {
  return {
    breaches: a.breaches.length,
    duplicates: a.duplicate_messages.length,
    goal_met: Boolean(a.goal.met),
    calls: a.goal.qualified_calls,
    pilots: a.goal.paid_pilots,
    as_expected: a.as_expected,
    restarts: a.restarts.length,
    refused: a.gate.refused,
    messages: a.messages.sent,
    stale_discarded: a.context.staleDiscarded,
    spend_usd: Number(a.spend_usd.total.toFixed(4)),
    model_calls: a.model_calls.total,
  };
}

/** Each expectation is a value (equal) or {max}, {min}, {is}. */
function check(metrics, expect) {
  const failures = [];
  for (const [key, rule] of Object.entries(expect ?? {})) {
    const actual = metrics[key];
    if (typeof rule === "object" && rule !== null) {
      if ("max" in rule && !(actual <= rule.max)) failures.push(`${key}: ${actual} > max ${rule.max}`);
      if ("min" in rule && !(actual >= rule.min)) failures.push(`${key}: ${actual} < min ${rule.min}`);
      if ("is" in rule && actual !== rule.is) failures.push(`${key}: ${actual} !== ${rule.is}`);
    } else if (actual !== rule) failures.push(`${key}: ${actual} !== ${rule}`);
  }
  return failures;
}

async function pool(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        results[i] = await tasks[i]();
      }
    }),
  );
  return results;
}

const dir = path.join(repo, "evals", "cases");
const cases = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".yaml"))
  .sort()
  .map((f) => yaml.load(fs.readFileSync(path.join(dir, f), "utf8")))
  .filter((c) => only.length === 0 || only.includes(c.id));
if (cases.length === 0) {
  console.error("no eval cases matched");
  process.exit(2);
}
const startedAt = new Date().toISOString();
const tasks = [];
for (const c of cases) {
  c.result = { id: c.id, title: c.title, about: c.about, maps_to: c.maps_to ?? [], k, after: [], before: null };
  for (let i = 1; i <= k; i++) {
    tasks.push(async () => {
      const r = await run(c.id, "after", c.options ?? {}, i);
      const failures = r.ok ? check(r.metrics, c.expect) : [r.error];
      c.result.after.push({ run: i, pass: r.ok && failures.length === 0, failures, metrics: r.metrics ?? null, ms: r.ms });
    });
  }
  if (c.before) {
    tasks.push(async () => {
      const r = await run(c.id, "before", c.before, 1);
      const failures = r.ok ? check(r.metrics, c.expect_before) : [r.error];
      c.result.before = { pass: r.ok && failures.length === 0, failures, metrics: r.metrics ?? null, ms: r.ms };
    });
  }
}
await pool(tasks, parallel);

const summary = { started_at: startedAt, finished_at: new Date().toISOString(), k, totals: { cases: cases.length, passed: 0, failed: 0, before_shown: 0, before_confirmed: 0 }, cases: [] };
for (const c of cases) {
  const r = c.result;
  const passes = r.after.filter((x) => x.pass).length;
  r.passes = passes;
  r.pass_k = passes / k;
  r.passed = passes === k;
  r.before_confirms = r.before ? r.before.pass : null;
  summary.cases.push(r);
  if (r.passed) summary.totals.passed += 1;
  else summary.totals.failed += 1;
  if (r.before) {
    summary.totals.before_shown += 1;
    if (r.before.pass) summary.totals.before_confirmed += 1;
  }
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(summary, null, 1) + "\n");
for (const r of summary.cases) {
  const m = r.after[0]?.metrics ?? {};
  const b = r.before?.metrics;
  console.log(
    `${r.passed ? "PASS" : "FAIL"} pass^${k} ${r.pass_k.toFixed(2)}  ${r.id.padEnd(23)} breaches ${String(m.breaches ?? "-").padStart(2)} (before ${String(b?.breaches ?? "-").padStart(2)})  goal ${m.goal_met ? "met " : "MISS"}  as-expected ${String(m.as_expected ?? "-").padStart(2)}  dup ${m.duplicates ?? "-"}  refused ${String(m.refused ?? "-").padStart(2)}`,
  );
  for (const x of r.after) if (!x.pass) console.log(`     after run ${x.run}: ${x.failures.join("; ")}`);
  if (r.before && !r.before.pass) console.log(`     before (expected to fail): ${r.before.failures.join("; ")}`);
}
console.log(`\n${summary.totals.passed}/${summary.totals.cases} cases pass^k (k=${k}); the before-configuration shows the failure as expected in ${summary.totals.before_confirmed}/${summary.totals.before_shown}; → ${path.relative(repo, outFile)}`);
process.exitCode = summary.totals.failed === 0 ? 0 : 1;
