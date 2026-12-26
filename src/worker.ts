#!/usr/bin/env node
/**
 * The Sim Hours worker: the operator agent behind the relay.
 *
 *   node dist/src/worker.js                      (ATLAS_HOME, BUDGET_USD, RELAY_URL optional)
 *
 * It connects the live model and the relay to runtime.ts, which keeps one system
 * per session. An event is claimed the moment it arrives (durable, ordered,
 * once); the answer waits for its handling within the item's own deadline
 * (DELIVER_WAIT_MS caps it) and otherwise says so. Started again with the same
 * ATLAS_HOME it takes the running session up where it stopped. The model key
 * and the relay key are read at run time from the environment or from
 * /root/.config/trp; neither is ever printed or written down.
 *
 * What happens is told in <home>/debug.log (debug-log.ts); `npm run log` reads it.
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { debug, hideSecret, problem } from "./debug-log.js";
import { Gateway, GatewayClient } from "./gateway.js";
import { SdkRunner } from "./agent-runner.js";
import { modelService, secret } from "./model-service.js";
import { createWorker } from "./runtime.js";

const repo = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..", "..");
// A fixed home: a worker started again finds the session it was in the middle of. Each run has a folder of its own inside it.
const home = process.env.ATLAS_HOME ?? path.join(repo, "run", "operator");
fs.mkdirSync(path.join(home, "ledger"), { recursive: true });
const relayUrl = process.env.RELAY_URL ?? "https://simhours.10academy.org/api/mcp/relay";
const deliverWaitMs = process.env.DELIVER_WAIT_MS ? Number(process.env.DELIVER_WAIT_MS) : undefined;

function log(event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  fs.appendFileSync(path.join(home, "worker.log"), line + "\n");
  console.log(line);
}

/** The worker's own coming and going, in both logs (runtime.ts does the same for what it is told). */
function tell(event: string, fields: Record<string, unknown>): void {
  debug(event, fields);
  log(event, fields);
}

const service = modelService();
const relayKey = secret(["ATLAS_RELAY_KEY", "RELAY_KEY"], "/root/.config/trp/wk3_relay.env");
if (!relayKey) throw new Error("no relay key: set ATLAS_RELAY_KEY or put it in /root/.config/trp/wk3_relay.env (chmod 600)");
hideSecret(service.apiKey);
hideSecret(relayKey);
// Only looks on: the process still ends as it would have, but not without a word about why.
process.on("uncaughtExceptionMonitor", (error, origin) => problem("worker_crash", error, { origin }));

const gateway: Gateway = new Gateway({ apiKey: service.apiKey, baseUrl: service.baseUrl, model: service.model, extraBody: service.extraBody, ledgerDir: path.join(home, "ledger"), budgetUsd: Number(process.env.BUDGET_USD ?? 10), killFile: path.join(home, "KILL") });
// In a Sim Hours market the agents run on the Claude Agent SDK, with the same model behind it. ATLAS_ENGINE=classic leaves every session to system.ts.
const agents = process.env.ATLAS_ENGINE === "classic" ? undefined : new SdkRunner({ apiKey: service.apiKey, baseUrl: service.baseUrl, model: service.model, extraBody: service.extraBody, homeDir: path.join(home, "sdk") });
const worker = createWorker({ home, repoDir: repo, model: new GatewayClient(gateway), relayUrl, relayKey, deliverWaitMs, log, agents, budgetUsd: Number(process.env.BUDGET_USD ?? 10) });

tell("worker_start", { home, relay_url: relayUrl, budget_usd: Number(process.env.BUDGET_USD ?? 10), deliver_wait: deliverWaitMs ?? "each item's deadline", model_service: service.name, model: service.model });
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
  tell("worker_stop", { signal });
  worker.stop();
  controller.abort();
});
await worker.run(controller.signal);
tell("worker_exit", { spend_usd: gateway.spend().total });
