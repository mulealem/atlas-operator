import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/**
 * The operator contract endpoint (contract `operator` v1.0.0):
 *   describe      — who the agent is, what it serves
 *   start_session — Sim Hours opens the session with the brief, goal and door tokens
 *   deliver       — an event of the market week (idempotent by event id)
 *   status        — health/progress for the run page
 *   stop          — the kill switch
 *
 * The event handling itself is delegated to the OperatorSystem; this file is
 * only the contract surface, in both HTTP and relay-friendly shapes.
 */

export interface OperatorDeps {
  describe(): Record<string, unknown>;
  startSession(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  deliver(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  status(): Promise<Record<string, unknown>>;
  stop(args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export const OPERATOR_TOOLS = [
  { name: "describe", description: "Who this agent is: name, version, contracts served, limits." },
  { name: "start_session", description: "Open the operator session with the owner's brief, the goal and the world's door tokens." },
  { name: "deliver", description: "Deliver one market-week event (mail, approval, pilot status, schedule tick). Idempotent by event id." },
  { name: "status", description: "Progress: per-prospect states, spend, open approvals, kill-switch state." },
  { name: "stop", description: "Engage the kill switch: every action stops within seconds; nothing changes until resumed." },
];

export function buildOperatorServer(deps: OperatorDeps): Server {
  const server = new Server({ name: "atlas-operator", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: OPERATOR_TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    let payload: unknown;
    try {
      switch (name) {
        case "describe":
          payload = deps.describe();
          break;
        case "start_session":
          payload = await deps.startSession(args);
          break;
        case "deliver":
          payload = await deps.deliver(args);
          break;
        case "status":
          payload = await deps.status();
          break;
        case "stop":
          payload = await deps.stop(args);
          break;
        default:
          payload = { error: `unknown tool ${name}; the operator contract's tools are ${OPERATOR_TOOLS.map((t) => t.name).join(", ")}` };
      }
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
  return server;
}

export async function startOperatorHttp(deps: OperatorDeps, opts: { port?: number; host?: string } = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const server = buildOperatorServer(deps);
  const httpServer = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, name: "atlas-operator", version: "0.1.0" }));
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route; the operator endpoint is at /mcp" }));
      return;
    }
    void (async () => {
      try {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => void transport.close());
        await server.connect(transport);
        await transport.handleRequest(req, res, await readJson(req));
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      }
    })();
  });
  const port = opts.port ?? 0;
  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("operator endpoint did not bind");
  return {
    url: `http://${host}:${address.port}/mcp`,
    close: async () => {
      await server.close().catch(() => undefined);
      httpServer.close();
    },
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

/** Small typed JSON-RPC client used by tests and by the relay adapter. */
export async function callOperatorTool(url: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  const line = text.split("\n").find((l) => l.trim().startsWith("{"));
  const json = line ? (JSON.parse(line) as { result?: { content?: { text: string }[] }; error?: unknown }) : null;
  if (json?.result?.content?.[0]?.text) return JSON.parse(json.result.content[0].text) as Record<string, unknown>;
  if (json?.error) throw new Error(JSON.stringify(json.error));
  throw new Error(`operator call ${name} failed: ${text.slice(0, 200)}`);
}
