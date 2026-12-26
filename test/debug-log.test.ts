/**
 * The debug log: an event can be followed from start to end, an error keeps what is needed to find it,
 * no key or token is ever written, and a log that cannot be written stops nothing.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { afresh, debug, hideSecretsIn, openDebugLog, problem, within, withModelLog } from "../src/debug-log.js";
import { SessionHost } from "../src/runtime.js";
import { OperatorSystem } from "../src/system.js";
import { ScriptedOperator } from "../src/testing/scripted-model.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "atlas-log-"));
const at = (hours: number): string => new Date(Date.parse("2027-01-04T09:00:00Z") + hours * 3_600_000).toISOString();
type Line = Record<string, any>; // eslint-disable-line
const lines = (home: string): Line[] => fs.readFileSync(path.join(home, "debug.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line);
const system = (home: string): OperatorSystem => new OperatorSystem({ homeDir: home, repoDir: REPO, tracesDir: path.join(home, "traces"), model: withModelLog(new ScriptedOperator("good")) });
const mail = (n: number, text: string): Record<string, unknown> => ({ event_id: `e${n}`, type: "mail.received", message_id: `in-${n}`, from: "maya@harborlane.example", subject: "Re", text, virtual_now: at(1) });
const read = (home: string, ...args: string[]) => spawnSync(process.execPath, [path.join(REPO, "scripts", "log.mjs"), "--home", home, ...args], { encoding: "utf8" });

afterEach(() => openDebugLog(undefined));

test("debug log: one event can be followed from its start to its end, with what the agent was shown and what it answered", async () => {
  const home = tmp();
  openDebugLog(path.join(home, "debug.log"));
  const sys = system(home);
  await sys.startSession({ session_id: "s", virtual_now: at(0) });
  await sys.deliver(mail(1, "Interesting. What does the pilot cost?"), { until: "handled" });
  await sys.idle();
  const mine = lines(home).filter((l) => l.event_id === "e1");
  const told = mine.map((l) => l.event as string);
  assert.equal(told[0], "event_start");
  assert.equal(told.at(-1), "event_done");
  for (const e of ["message_read", "turn_start", "model_call", "agent_step", "effect", "turn_end"]) assert.ok(told.includes(e), `${e} is told`);
  const step = mine.find((l) => l.event === "agent_step" && l.action?.name === "mail.reply")!;
  assert.equal(step.company, "harbor-lane");
  const call = mine.find((l) => l.event === "model_call" && l.turn === step.turn)!;
  assert.match(call.system, /TOOLS you may call/, "the whole prompt is there, not a digest of it");
  assert.ok(call.answer.length > 0);
});

test("debug log: work that runs side by side is told under its own event", async () => {
  const home = tmp();
  openDebugLog(path.join(home, "debug.log"));
  const work = (id: string) => afresh({ event_id: id }, async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, Math.random() * 4));
      await within({ turn: `${id}-t` }, async () => debug("inside", { mine: id }));
    }
  });
  await within({ event_id: "outer", item: "m1" }, () => Promise.all([work("a"), work("b"), work("c")]));
  const got = lines(home);
  assert.equal(got.length, 15);
  assert.ok(got.every((l) => l.event_id === l.mine && l.turn === `${l.mine}-t` && l.item === undefined));
});

test("debug log: every failed try of an event is told, with its cause and its place in the code", async () => {
  const home = tmp();
  openDebugLog(path.join(home, "debug.log"));
  const sys = system(home);
  await sys.startSession({ session_id: "s", virtual_now: at(0) });
  (sys as unknown as { dispatch: () => Promise<never> }).dispatch = async () => {
    throw new Error("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:9") });
  };
  await sys.deliver(mail(2, "hello"), { until: "handled" }).catch(() => undefined);
  await sys.idle();
  const errors = lines(home).filter((l) => l.event === "event_error" && l.event_id === "e2");
  assert.deepEqual(errors.map((l) => [l.attempt, l.tried_again]), [[1, true], [2, true], [3, false]]);
  assert.match(errors[0]!.cause, /ECONNREFUSED/);
  assert.match(errors[0]!.stack, /debug-log\.test\.js:\d+/);
  const shown = read(home, "--errors");
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /✗ event_error\s+e2 .*fetch failed \(Error: connect ECONNREFUSED/);
  assert.doesNotMatch(shown.stdout, /event_done/);
});

test("debug log: no key or door token is written, wherever it turns up", async () => {
  const home = tmp();
  openDebugLog(path.join(home, "debug.log"));
  const args = {
    run_id: "r1",
    brief: "sell pilots",
    world: { mcp_url: "https://w.example/mcp?access_token=in-the-url-1234", tokens: { market: "mkt-9f8e7d6c5b4a", office: ["off-1a2b3c4d5e6f"] }, door: { authorization: "Bearer head+er/123456789" } },
  };
  hideSecretsIn(args);
  const secrets = ["in-the-url-1234", "mkt-9f8e7d6c5b4a", "off-1a2b3c4d5e6f", "head+er/123456789", "never-seen-before"];
  debug("args", { args });
  problem("door", new Error(`POST https://w.example/mcp?access_token=${encodeURIComponent("head+er/123456789")} refused mkt-9f8e7d6c5b4a`, { cause: new Error("sent off-1a2b3c4d5e6f") }));
  debug("text", { note: "the door said: in-the-url-1234 is not valid", header: "Bearer never-seen-before", api_key: "never-seen-before", url: "https://x.example/?token=never-seen-before", "mkt-9f8e7d6c5b4a": 1 });
  await within({ note: "off-1a2b3c4d5e6f" }, async () => debug("carried"));
  const raw = fs.readFileSync(path.join(home, "debug.log"), "utf8");
  assert.equal(raw.trim().split("\n").length, 4);
  for (const s of secrets) assert.ok(!raw.includes(s) && !raw.includes(encodeURIComponent(s)), `${s.slice(0, 6)}… is not in the log`);
  assert.ok(raw.includes("sell pilots") && raw.includes("https://w.example/mcp"), "what is no secret stays readable");
  assert.equal(fs.statSync(path.join(home, "debug.log")).mode & 0o077, 0, "it holds what customers wrote: its owner alone may read it");
});

test("debug log: a session's door tokens are known to the log before its doors are tried", async () => {
  const home = tmp();
  openDebugLog(path.join(home, "debug.log"));
  const token = "tok-5e55-1on5-ecre7";
  const host = new SessionHost({ home, repoDir: REPO, model: new ScriptedOperator("good"), relayUrl: "", relayKey: "", timeScale: 1000, log: () => undefined });
  await host.start({ run_id: "r2", virtual_now: at(0), world: { mcp_url: "http://127.0.0.1:9/mcp", market_token: token } });
  const raw = fs.readFileSync(path.join(home, "debug.log"), "utf8");
  assert.match(raw, /"event":"door_not_open"/, "a door that does not open says so");
  assert.ok(!raw.includes(token));
});

test("debug log: the worker program tells its start, why it cannot connect, its stop and a crash, and none of its keys", async () => {
  const run = (home: string, ms: number, ...before: string[]): Promise<number | null> => {
    const env = { ...process.env, ATLAS_HOME: home, DEEPSEEK_API_KEY: "made-up-model-key", ATLAS_RELAY_KEY: "made-up-relay-key", RELAY_URL: "http://127.0.0.1:2/relay" };
    const child = spawn(process.execPath, [...before, path.join(REPO, "dist", "src", "worker.js")], { env, stdio: "ignore" });
    const stop = setTimeout(() => child.kill("SIGTERM"), ms);
    return new Promise((resolve) => child.on("exit", (code) => { clearTimeout(stop); resolve(code); }));
  };
  const [calm, crashed] = [tmp(), tmp()];
  const crash = path.join(crashed, "crash.mjs");
  fs.writeFileSync(crash, 'setTimeout(() => { Promise.reject(new Error("nobody caught this")); }, 1200);');
  const [, code] = await Promise.all([run(calm, 2_500), run(crashed, 20_000, "--import", crash)]);
  const told = lines(calm);
  assert.deepEqual([told[0]!.event, told.at(-1)!.event], ["worker_start", "worker_exit"]);
  assert.ok(told.some((l) => l.event === "worker_stop" && l.signal === "SIGTERM"));
  assert.match(told.find((l) => l.event === "relay_connect_error")!.error, /fetch failed \(.*ECONNREFUSED/, "with the reason, not only that it failed");
  assert.equal(code, 1, "a crash still ends the process");
  assert.match(lines(crashed).find((l) => l.event === "worker_crash")!.stack, /nobody caught this[\s\S]*crash\.mjs/);
  for (const h of [calm, crashed]) for (const f of ["debug.log", "worker.log"]) assert.doesNotMatch(fs.readFileSync(path.join(h, f), "utf8"), /made-up/);
});

test("debug log: a log that cannot be written stops nothing, and without one nothing is written", () => {
  const home = tmp();
  debug("nobody listens"); // no file was opened
  fs.writeFileSync(path.join(home, "a-file"), "");
  openDebugLog(path.join(home, "a-file", "debug.log")); // a folder that cannot be
  assert.doesNotThrow(() => debug("lost", { x: 1 }));
  openDebugLog(path.join(home, "debug.log"));
  const round: Record<string, unknown> = { big: 10n };
  round.self = round;
  assert.doesNotThrow(() => debug("round", { round, get bad() { throw new Error("no"); } }));
  debug("after");
  assert.equal(lines(home).at(-1)!.event, "after");
});

test("debug log: a full file makes way for a new one, three old ones are kept, and the reader reads them in order", () => {
  const home = tmp();
  openDebugLog(path.join(home, "debug.log"), { maxBytes: 2_000 });
  for (let i = 0; i < 100; i++) debug("n", { i, pad: "x".repeat(100) });
  const files = fs.readdirSync(home).sort();
  assert.deepEqual(files, ["debug.1.log", "debug.2.log", "debug.3.log", "debug.log"]);
  assert.ok(files.every((f) => fs.statSync(path.join(home, f)).size <= 2_000));
  const shown = [...read(home, "--all").stdout.matchAll(/ i=(\d+)/g)].map((m) => Number(m[1]));
  assert.equal(shown.at(-1), 99);
  assert.deepEqual(shown, Array.from({ length: shown.length }, (_, k) => 100 - shown.length + k), "no line is missing in between");
});

test("debug log: the reader says what it does not know, and where a log would be", () => {
  const home = tmp();
  const none = read(home);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /There is no debug log at/);
  fs.writeFileSync(path.join(home, "debug.log"), '{"at":"2027-01-04T09:00:00.000Z","level":"info","event":"x"}\n{"at":"2027-');
  assert.match(read(home).stdout, /1 lines? since/, "a line cut short by a crash is passed over");
  assert.equal(read(home, "--eror").status, 1);
  assert.match(read(home, "--errors").stdout, /Nothing went wrong/);
});
