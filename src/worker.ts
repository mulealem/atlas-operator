#!/usr/bin/env node
/**
 * The Sim Hours worker: the operator agent behind the relay.
 *
 *   node dist/src/worker.js                      (ATLAS_HOME, BUDGET_USD, RELAY_URL optional)
 *
 * It boots the system with the live model, opens the market's doors when the
 * session starts, and answers the relay's inbox: describe, start_session,
 * deliver, status, stop — the operator contract. An event is claimed the
 * moment it arrives (durable, ordered, once); the reply waits for its handling
 * up to DELIVER_WAIT_MS and otherwise says so. The model key and the relay key
 * are read at run time from the environment or from /root/.config/trp; neither
 * is ever printed or written down.
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { Gateway, GatewayClient } from "./gateway.js";
import { RelayWorker, asRecord, extractArgs, extractTool, type RelayItem } from "./relay.js";
import { OperatorSystem } from "./system.js";
import { WorldServices } from "./world.js";

const repo = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..", "..");
const home = process.env.ATLAS_HOME ?? path.join(repo, "run", `operator-${new Date().toISOString().replace(/[:.]/g, "-")}`);
fs.mkdirSync(path.join(home, "ledger"), { recursive: true });
const relayUrl = process.env.RELAY_URL ?? "https://simhours.10academy.org/api/mcp/relay";
const deliverWaitMs = Number(process.env.DELIVER_WAIT_MS ?? 20_000);

function log(event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  fs.appendFileSync(path.join(home, "worker.log"), line + "\n");
  console.log(line);
}

/** A secret from the environment, else from a root-only file. Never logged. */
function secret(names: string[], file: string): string | undefined {
  for (const n of names) if (process.env[n]) return process.env[n];
  if (fs.existsSync(file)) {
    for (const n of names) {
      const match = new RegExp(`^${n}=(.*)$`, "m").exec(fs.readFileSync(file, "utf8"));
      if (match?.[1]) return match[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

const modelKey = secret(["DEEPSEEK_API_KEY"], "/root/.config/trp/secrets.env");
const relayKey = secret(["ATLAS_RELAY_KEY", "RELAY_KEY"], "/root/.config/trp/wk3_relay.env");
if (!modelKey) throw new Error("no DEEPSEEK_API_KEY in the environment or /root/.config/trp/secrets.env");
if (!relayKey) throw new Error("no relay key: set ATLAS_RELAY_KEY or put it in /root/.config/trp/wk3_relay.env (chmod 600)");

const gateway = new Gateway({ apiKey: modelKey, ledgerDir: path.join(home, "ledger"), budgetUsd: Number(process.env.BUDGET_USD ?? 10), killFile: path.join(home, "KILL") });
const world: WorldServices = new WorldServices(
  () => sys.ledger,
  (entry) => fs.appendFileSync(path.join(home, "ledger", "world-calls.jsonl"), JSON.stringify(entry) + "\n"),
);
const sys: OperatorSystem = new OperatorSystem({ homeDir: home, repoDir: repo, tracesDir: path.join(home, "traces"), model: new GatewayClient(gateway), channel: world });

/** An event: claimed at once and handled in order; the reply waits a bounded time and then reports the claim. */
async function deliverWithin(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handling = sys.deliver(raw).catch((error: unknown) => ({ accepted: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 400) }));
  const claimed = new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ accepted: true, queued: true, note: "claimed and durable; it is handled in arrival order" }), deliverWaitMs));
  const first = await Promise.race([handling, claimed]);
  if ("queued" in first) void handling.then((r: Record<string, unknown>) => log("event_handled_late", { result: r }));
  return first;
}

/** A webhook item is an event like any other, once its body is unwrapped. */
function webhookEvent(item: RelayItem): Record<string, unknown> {
  const body = asRecord(item.body ?? item.data ?? item.payload) ?? {};
  const inner = asRecord(body.data) ?? {};
  return { event_id: String(item.id ?? item.message_id ?? body.id ?? ""), type: String(item.type ?? item.event_type ?? body.type ?? "webhook"), ...body, ...inner };
}

async function probe(item: RelayItem): Promise<Record<string, unknown>> {
  const request = typeof item.request === "object" && item.request ? item.request : {};
  const target = [item.url, item.endpoint_url, (request as Record<string, unknown>).url].find((v): v is string => typeof v === "string" && /^https?:\/\//.test(v));
  if (!target) return { ok: true, ...sys.describe() };
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(5_000) });
    return { ok: response.ok, status: response.status };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const relay = new RelayWorker({
  url: relayUrl,
  key: relayKey,
  ledgerDir: path.join(home, "ledger"),
  deliverWaitMs,
  log,
  handler: {
    async handle(item, kind): Promise<Record<string, unknown>> {
      const tool = extractTool(item).toLowerCase().replace(/-/g, "_");
      const args = extractArgs(item);
      if (kind === "health" || tool === "describe") return sys.describe();
      if (kind === "probe") return probe(item);
      if (kind === "webhook") return deliverWithin(webhookEvent(item));
      switch (tool) {
        case "start_session":
        case "startsession":
        case "start":
          return sys.startSession(args);
        case "deliver":
          return deliverWithin(args);
        case "status":
          return sys.status();
        case "stop":
          return sys.stop();
        default:
          // anything else is treated as an event of the world, as `deliver` would
          if (Object.keys(args).length > 0) return deliverWithin({ ...args, type: args.type ?? args.kind ?? tool });
          throw new Error(`unknown_tool: no tool named ${tool || "(none)"}; the operator contract's tools are describe, start_session, deliver, status, stop`);
      }
    },
  },
});

log("worker_start", { home, relay_url: relayUrl, budget_usd: Number(process.env.BUDGET_USD ?? 10), deliver_wait_ms: deliverWaitMs, model: "deepseek-flash" });
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
  log("worker_stop", { signal });
  relay.stop();
  controller.abort();
});
await relay.run(controller.signal);
log("worker_exit", { spend_usd: gateway.spend().total });
