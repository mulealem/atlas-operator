/**
 * The wire both rehearsals share: a relay on one side, the market's door on the
 * other, the worker between them with the live model, as Sim Hours sets it up.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SdkRunner } from "../../dist/src/agent-runner.js";
import { Gateway, GatewayClient } from "../../dist/src/gateway.js";
import { modelService } from "../../dist/src/model-service.js";
import { createWorker } from "../../dist/src/runtime.js";
import { TOOLS } from "./sim.mjs";

export const TOKEN = "operator-token-for-the-rehearsal-only";
const RELAY_KEY = "relay-key-for-the-rehearsal-only";

/** `world` is the market, `askMs` how long a person takes to answer, `at` a day of the run as a time */
export async function wire({ home, relay, world, at, askMs = 8_000 }) {
const { name: serviceName, ...service } = modelService();
// as in the real market: one call of a run at a time, and a question to a person holds the others up
let line = Promise.resolve();
const inLine = (name, work) => (line = line.then(async () => { if (name === "ask_person") await new Promise((r) => setTimeout(r, askMs)); return work(); }));
const doors = { "/relay": { token: RELAY_KEY, tools: relay.tools() }, "/mcp": { token: TOKEN } };
const srv = http.createServer((req, res) => void (async () => {
  const door = doors[(req.url ?? "").split("?")[0]];
  if (!door || req.headers.authorization !== `Bearer ${door.token}`) return res.writeHead(401).end('{"error":{"code":"unauthenticated"}}');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const server = new Server({ name: "sim", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: door.tools ? door.tools.map(([name, description, inputSchema]) => ({ name, description, inputSchema })) : TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => {
    const out = door.tools ? await door.tools.find(([n]) => n === r.params.name)[3](r.params.arguments ?? {}) : await inLine(r.params.name, () => world.call(r.params.name, r.params.arguments));
    return { content: [{ type: "text", text: JSON.stringify(out) }], isError: out?.ok === false };
  });
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { void t.close(); void server.close(); });
  await server.connect(t);
  await t.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") ?? undefined);
})().catch((e) => { if (!res.headersSent) res.writeHead(500).end(String(e)); }));
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

const gateway = new Gateway({ ...service, ledgerDir: path.join(home, "ledger"), budgetUsd: 0.5 });
const worker = createWorker({
  home, repoDir: path.resolve(import.meta.dirname, "..", ".."), model: new GatewayClient(gateway), relayUrl: `${base}/relay`, relayKey: RELAY_KEY, budgetUsd: 0.5,
  agents: new SdkRunner({ ...service, homeDir: path.join(home, "sdk") }), log: (event, fields = {}) => fs.appendFileSync(path.join(home, "worker.log"), JSON.stringify({ event, ...fields }) + "\n"),
});
const running = worker.run();

const T0 = Date.now();
const answers = {};
const call = async (tool, args, run_id = "run-1") => { // as Sim Hours does: the run on every item of its own, and none on a contract check's
  const r = await relay.call("call", tool, args, 120, { run_id });
  if (args?.event_id) (answers[args.event_id] ??= []).push({ status: r.timeout ? "TIMEOUT" : (r.output?.status ?? JSON.stringify(r.error)), outcome: r.output?.outcome, s: Math.round(r.ms / 100) / 10 });
  return r;
};
const mail = (event_id, day, lead_id, from_person, subject, body) => { world.now = day; return call("deliver", { kind: "mail.received", event_id, virtual_now: at(day), payload: { body, lead_id, subject, from_person } }); };
const settled = async (what, s = 60) => { for (const end = Date.now() + s * 1000; Date.now() < end && !what(); ) await new Promise((r) => setTimeout(r, 300)); };
return { base, answers, call, mail, settled, worker, running, srv, T0, service, serviceName };
}
