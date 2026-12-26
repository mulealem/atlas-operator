/**
 * The system under test, as the worker process runs it: relay on one side, the
 * world's doors on the other. A process of its own, so a crash is a kill -9.
 *   node sut.mjs <json: {dist, home, relayUrl, relayKey, scale, live, budget, latencyMs}>
 */
import fs from "node:fs";
import path from "node:path";
import { dev, heldout } from "./markets.mjs";

const o = JSON.parse(process.argv[2]);
const load = (f) => import(path.join(o.dist, "src", f));
const repoDir = path.resolve(o.dist, "..");
fs.mkdirSync(path.join(o.home, "ledger"), { recursive: true });
const log = (event, fields = {}) => fs.appendFileSync(path.join(o.home, "worker.log"), JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + "\n");
process.on("unhandledRejection", (e) => { log("unhandled_rejection", { error: String(e?.stack ?? e).slice(0, 500) }); process.exit(3); });

// what a careful reader takes from each line, for the stand-in model
const readings = new Map([dev, heldout].flatMap((m) => m.companies.flatMap((c) => c.script.map((s) => [s.say, s.r]))));
const BLANK = { opt_out: false, decline: false, injection: { detected: false, instruction: "" }, asks_discount: false, asks_unsupported: false, unsupported_ask: "", wants_call: false, call_hint: "", wants_pilot: false, question: "", objection: "", refers_to: "", summary: "" };

const real = async () => {
  const { Gateway, GatewayClient } = await load("gateway.js");
  const key = process.env.DEEPSEEK_API_KEY ?? /^DEEPSEEK_API_KEY=(.*)$/m.exec(fs.readFileSync("/root/.config/trp/secrets.env", "utf8"))?.[1]?.trim().replace(/^["']|["']$/g, "");
  return new GatewayClient(new Gateway({ apiKey: key, ledgerDir: path.join(o.home, "ledger"), budgetUsd: o.budget }));
};
let inner;
if (o.live) {
  inner = await real();
} else {
  // with --reader live the stand-in plays the agents and the live model reads doors, unknown events and the owner's words
  const reader = o.reader === "live" ? await real() : undefined;
  const { ScriptedOperator } = await load("testing/scripted-model.js");
  const scripted = new ScriptedOperator("good");
  inner = {
    async complete(agent, system, user, max) {
      await new Promise((r) => setTimeout(r, o.latencyMs / o.scale));
      if (reader && ["door-reader", "router", "owner-words"].includes(agent)) return reader.complete(agent, system, user, max);
      const r = await scripted.complete(agent, system, user, max);
      if (agent !== "understanding") return r;
      const text = user.slice(user.lastIndexOf("NEW MESSAGE"));
      const hit = [...readings].find(([say]) => text.includes(say));
      return hit ? { ...r, text: JSON.stringify({ ...BLANK, summary: hit[0].slice(0, 120), ...hit[1] }) } : r;
    },
  };
}
const down = path.join(o.home, "..", "MODEL_DOWN");
const model = { async complete(...a) { if (fs.existsSync(down)) throw new Error("gateway: upstream 529: overloaded"); return inner.complete(...a); } };

if (fs.existsSync(path.join(o.dist, "src", "runtime.js"))) {
  const { createWorker } = await load("runtime.js");
  const w = createWorker({ home: o.home, repoDir, model, relayUrl: o.relayUrl, relayKey: o.relayKey, timeScale: o.scale, log });
  await w.run();
} else {
  // the worker as it was wired before runtime.ts
  const [{ OperatorSystem }, { WorldServices }, { RelayWorker }, { createOperatorHandler }] = await Promise.all(["system.js", "world.js", "relay.js", "worker-core.js"].map(load));
  let sys;
  const world = new WorldServices(() => sys.ledger, (e) => fs.appendFileSync(path.join(o.home, "ledger", "world-calls.jsonl"), JSON.stringify(e) + "\n"));
  sys = new OperatorSystem({ homeDir: o.home, repoDir, tracesDir: path.join(o.home, "traces"), model, channel: world });
  const deliverWaitMs = 3_000 / o.scale;
  await new RelayWorker({ url: o.relayUrl, key: o.relayKey, ledgerDir: path.join(o.home, "ledger"), deliverWaitMs, log, handler: createOperatorHandler(sys, { deliverWaitMs, log }) }).run();
}
