#!/usr/bin/env node
/**
 * Reads the debug log (src/debug-log.ts).
 *
 *   npm run log                              the last 40 lines
 *   npm run log -- --errors                  only what went wrong
 *   npm run log -- --events                  one line per event: how long, how it ended, how many errors
 *   npm run log -- --event <id>              one event, from its arrival to its answer
 *   npm run log -- --company <id>            everything about one company
 *   npm run log -- --turn <id>               one agent turn, such as conversation-12
 *   npm run log -- --name model_call         one kind of line
 *   ... --full                               every field: the prompts, the model's answers, where in the code an error came from
 *   ... --last 200 | --all                   more lines
 *   ... --follow                             new lines as they come
 *   ... --home run/operator-live             which run; else ATLAS_HOME, else the log written to last
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const repo = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const KNOWN = ["errors", "events", "event", "company", "turn", "name", "full", "last", "all", "follow", "home", "help"];
const has = (n) => argv.includes(`--${n}`);
const value = (n) => {
  const i = argv.indexOf(`--${n}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) stop(`--${n} needs a value`);
  return v;
};
const stop = (text) => {
  console.error(text);
  process.exit(1);
};
const wrong = argv.find((a) => a.startsWith("--") && !KNOWN.includes(a.slice(2)));
if (wrong || has("help")) {
  const help = /\/\*\*\n([\s\S]*?)\n \*\//.exec(fs.readFileSync(url.fileURLToPath(import.meta.url), "utf8"))[1].replace(/^ \* ?/gm, "");
  if (wrong) stop(`${wrong} is not something this command knows.\n\n${help}`);
  console.log(help);
  process.exit(0);
}
process.stdout.on("error", () => process.exit(0)); // the reader at the other end of a pipe has seen enough

// ── which file ──
function newest() {
  const run = path.join(repo, "run");
  const logs = fs.existsSync(run) ? fs.readdirSync(run).map((d) => path.join(run, d, "debug.log")).filter((f) => fs.existsSync(f)) : [];
  return logs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}
const home = value("home") ?? process.env.ATLAS_HOME;
const file = home ? path.join(path.resolve(home), "debug.log") : newest();
if (!file || !fs.existsSync(file)) stop(`There is no debug log ${file ? `at ${file}` : "under run/ yet"}. A worker started from this version of the code writes one; one that was started earlier has to be restarted first.`);

const parse = (text) =>
  text.split("\n").flatMap((l) => {
    try {
      return l ? [JSON.parse(l)] : [];
    } catch {
      return []; // the last line of a process that was killed while it wrote
    }
  });
const old = [3, 2, 1].map((n) => file.replace(/\.log$/, `.${n}.log`)).filter((f) => fs.existsSync(f));
const rows = [...old, file].flatMap((f) => parse(fs.readFileSync(f, "utf8")));

// ── which lines ──
const want = { event: value("event"), company: value("company")?.toLowerCase(), turn: value("turn"), name: value("name") };
const aboutCompany = (r, c) => [r.company, r.result?.prospect, r.args?.prospect].some((v) => String(v ?? "").toLowerCase() === c) || String(r.effect ?? "").toLowerCase().split(/[:|]/).includes(c);
const fits = (r) =>
  (!has("errors") || r.level === "error") &&
  (!want.event || r.event_id === want.event) &&
  (!want.company || aboutCompany(r, want.company)) &&
  (!want.turn || r.turn === want.turn) &&
  (!want.name || r.event === want.name);

// ── how a line reads ──
const tint = process.stdout.isTTY && !process.env.NO_COLOR;
const red = (t) => (tint ? `\x1b[31m${t}\x1b[0m` : t);
const dim = (t) => (tint ? `\x1b[2m${t}\x1b[0m` : t);
const one = (v, max = 150) => {
  const t = (typeof v === "string" ? v : (JSON.stringify(v) ?? "")).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const secs = (ms) => (ms === undefined ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const SHOWN = new Set(["at", "level", "event", "session", "item", "event_id", "kind", "turn", "agent", "company", "stack"]);
const rest = (r) => Object.entries(r).filter(([k, v]) => !SHOWN.has(k) && v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)).map(([k, v]) => `${k}=${one(v, 90)}`).join("  ");
const yes = (u) => Object.entries(u ?? {}).filter(([k, v]) => k !== "by_model" && k !== "summary" && (v === true || v?.detected || (typeof v === "string" && v))).map(([k, v]) => (typeof v === "string" ? `${k}: ${one(v, 50)}` : k));
const TELL = {
  item_in: (r) => `${r.tool || r.kind || "item"} arrived${r.deadline ? `, wanted by ${r.deadline}` : ""}`,
  item_answered: (r) => `answered after ${secs(r.ms)}: ${r.answer?.error ? one(r.answer.error) : (r.answer?.output?.status ?? "ok")}`,
  event_start: (r) => `work begins${r.attempt > 1 ? ` (try ${r.attempt})` : ""}, market time ${r.market_time}, ${r.waiting_behind || "nothing"} waiting behind it`,
  event_done: (r) => `done after ${secs(r.ms)}: ${one(r.result?.outcome ?? r.result?.note ?? r.result, 110)}`,
  message_read: (r) => `${r.person} wrote "${one(r.text, 80)}" → ${yes(r.read_as).join(", ") || "nothing asked"}${r.read_as?.by_model ? "" : " (read by the rules only)"}`,
  turn_start: (r) => one(r.trigger),
  turn_end: (r) => `${r.steps} step${r.steps === 1 ? "" : "s"}, ${secs(r.ms)}; did: ${r.done?.join(", ") || "nothing"}${r.refused?.length ? `; refused: ${r.refused.join(", ")}` : ""}${r.held?.length ? `; waits for the owner: ${r.held.join(", ")}` : ""}`,
  agent_step: (r) => `step ${r.step}: ${r.action ? r.action.name : "no action"} → ${r.outcome}${r.rule ? ` (${r.rule})` : ""}: ${one(r.result, 110)}`,
  model_call: (r) => `${r.asked_as}: ${r.input_size} in, ${r.output_size} out, ${secs(r.ms)} → ${one(r.answer, 90)}`,
  market_call: (r) => (r.tool ? `${r.method} (${r.tool}) ${one(r.args, 60)} → ${one(r.result, 70)}` : rest(r)),
  effect: (r) => `${r.effect}: ${one(r.result ?? r.why, 110)}`,
  owner_told: (r) => one(r.text, 160),
};
function show(r) {
  const who = [r.event_id ?? r.job, r.turn, r.company].filter(Boolean).join(" · ");
  const bad = r.level === "error";
  const text = bad ? `${r.error}${r.cause ? ` (${r.cause})` : ""}${r.step ? `  [step ${r.step}]` : ""}` : (TELL[r.event] ?? rest)(r);
  const line = `${dim(r.at.slice(11, 23))} ${bad ? "✗" : " "} ${r.event.padEnd(18)} ${who.padEnd(34)} ${bad ? one(text, 260) : text}`;
  console.log(bad ? red(line) : line);
  if (!has("full")) return;
  for (const [k, v] of Object.entries(r)) {
    if (["at", "level", "event"].includes(k)) continue;
    const t = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    console.log(t.includes("\n") ? `    ${k}:\n${t.replace(/^/gm, "      ")}` : `    ${k}: ${t}`);
  }
  console.log("");
}

// ── the answer ──
const chosen = rows.filter(fits);
const errors = rows.filter((r) => r.level === "error").length;
const from = rows[0]?.at.slice(0, 19).replace("T", " ");
const shownAs = path.relative(process.cwd(), file);
console.log(dim(`${shownAs.startsWith("..") ? file : shownAs}: ${rows.length} lines${from ? ` since ${from} UTC` : ""}, ${errors} error${errors === 1 ? "" : "s"}. Times are UTC.`));

if (has("events")) {
  const seen = new Map();
  for (const r of rows.filter((x) => x.event_id)) {
    const e = seen.get(r.event_id) ?? { id: r.event_id, kind: "", at: r.at, tries: 0, turns: new Set(), errors: 0, end: undefined, company: "" };
    if (r.event === "event_start") Object.assign(e, { kind: r.kind, tries: e.tries + 1, market: r.market_time });
    if (r.event === "event_done") Object.assign(e, { end: r, company: r.result?.prospect ?? e.company });
    if (r.turn) e.turns.add(r.turn);
    if (r.level === "error") e.errors += 1;
    seen.set(r.event_id, e);
  }
  const table = [...seen.values()].filter((e) => (!has("errors") || e.errors > 0) && (!want.event || e.id === want.event) && (!want.company || String(e.company).toLowerCase() === want.company));
  for (const e of has("all") ? table : table.slice(-Number(value("last") ?? 40))) {
    const end = e.end ? `${secs(e.end.ms)}, ${one(e.end.result?.outcome ?? e.end.result?.note ?? "handled", 60)}` : e.tries > 0 ? "NOT FINISHED" : "not worked on";
    const line = `${dim(e.at.slice(11, 19))} ${e.errors ? "✗" : " "} ${e.id.padEnd(22)} ${(e.kind || "").padEnd(18)} ${String(e.company).padEnd(16)} ${e.turns.size} turn${e.turns.size === 1 ? " " : "s"}  ${end}${e.tries > 1 ? `, ${e.tries} tries` : ""}${e.errors ? `, ${e.errors} error${e.errors === 1 ? "" : "s"}` : ""}`;
    console.log(e.errors || !e.end ? red(line) : line);
  }
} else {
  // one event, turn or company is a story: it is told whole
  const whole = has("all") || ((want.event || want.turn || want.company) && !has("last"));
  const lines = whole ? chosen : chosen.slice(-Number(value("last") ?? 40));
  if (lines.length < chosen.length) console.log(dim(`… ${chosen.length - lines.length} earlier lines (--all shows them)`));
  lines.forEach(show);
  if (chosen.length === 0) console.log(has("errors") ? "Nothing went wrong." : "No line fits.");
}

if (has("follow")) {
  let at = fs.statSync(file).size;
  let held = "";
  setInterval(() => {
    if (!fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size < at) at = 0; // a new file was begun
    if (size === at) return;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - at);
    fs.readSync(fd, buf, 0, buf.length, at);
    fs.closeSync(fd);
    at = size;
    const text = held + buf.toString("utf8");
    held = text.slice(text.lastIndexOf("\n") + 1);
    parse(text.slice(0, text.length - held.length)).filter(fits).forEach(show);
  }, 500);
}
