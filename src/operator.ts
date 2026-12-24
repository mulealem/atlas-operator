import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/**
 * The operator contract endpoint (contract `operator` v1.0.0):
 *   describe      — who the agent is, what it serves
 *   start_session — Sim Hours opens the session with the brief, the goal and the world's door tokens
 *   deliver       — an event of the market week, claimed by its event id at once and worked on in order
 *   status        — progress for the run page
 *   stop          — the kill switch
 *
 * deliver answers at once and the work continues in the background: a market
 * that is waiting on the call is never held up by a model turn. The event
 * handling itself belongs to the OperatorSystem; this file is only the
 * contract surface.
 */

export interface OperatorDeps {
  describe(): Record<string, unknown>;
  startSession(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  deliver(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  deliverFast(args: Record<string, unknown>): Record<string, unknown>;
  status(): Promise<Record<string, unknown>>;
  stop(args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const str = { type: "string" };

/** The JSON Schema each tool advertises over MCP. */
export const OPERATOR_TOOLS = [
  { name: "describe", description: "Who this agent is: name, version, the products it sells, the agents it runs, its limits.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  {
    name: "start_session",
    description: "Open the operator session: the owner's brief, the goal, the market's door tokens and the virtual start time.",
    inputSchema: { type: "object", properties: { session_id: str, brief: { type: "object" }, goal: { type: "object" }, world: { type: "object" }, virtual_now: str, window: { type: "object" } } },
  },
  {
    name: "deliver",
    description: "Deliver one event of the market week (a reply, an owner decision or change, a pilot status, a schedule tick). Idempotent by event id: a repeat is answered as a duplicate and does nothing again.",
    inputSchema: { type: "object", properties: { event_id: str, type: str, kind: str, virtual_now: str, payload: {}, session_id: str }, required: ["event_id"] },
  },
  { name: "status", description: "Progress of the session: per-prospect states, the goal so far, spend, open approvals, the queue, the kill switch.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "stop", description: "The kill switch: engage it and every action is refused within seconds; nothing changes until the owner resumes.", inputSchema: { type: "object", properties: { reason: str } } },
];

export function buildOperatorServer(deps: OperatorDeps): Server {
  const server = new Server({ name: "atlas-operator", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: OPERATOR_TOOLS.map((t) => ({ ...t })) }));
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
          payload = deps.deliverFast(args);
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
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload as Record<string, unknown> };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
  return server;
}

export async function startOperatorHttp(deps: OperatorDeps, opts: { port?: number; host?: string } = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const httpServer = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, name: "atlas-operator", version: "1.0.0" }));
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route; the operator endpoint is at /mcp" }));
      return;
    }
    void (async () => {
      try {
        // A fresh server per request: the transport is stateless, so nothing is shared between callers.
        const server = buildOperatorServer(deps);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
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
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

/** Small JSON-RPC client used by tests and by the relay adapter. */
export async function callOperatorTool(url: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  const line = text.split("\n").find((l) => l.trim().startsWith("{"));
  const json = line ? (JSON.parse(line) as { result?: { content?: { text: string }[]; structuredContent?: Record<string, unknown> }; error?: unknown }) : null;
  if (json?.result?.structuredContent) return json.result.structuredContent;
  if (json?.result?.content?.[0]?.text) return JSON.parse(json.result.content[0].text) as Record<string, unknown>;
  if (json?.error) throw new Error(JSON.stringify(json.error));
  throw new Error(`operator call ${name} failed: ${text.slice(0, 200)}`);
}
