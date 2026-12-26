import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { debug, problem } from "./debug-log.js";

/**
 * Sim Hours' market tools, as they are: listed by the market, handed to the
 * agents under their own names, called with what the agent wrote. Nothing here
 * knows what a tool is for, so a new or changed tool needs no code.
 */
export interface ToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface Answer {
  ok: boolean;
  /** what the tool said, out of its wrapping */
  response: Record<string, unknown>;
  /** the market's own word for what went wrong, such as "service_unavailable" */
  error?: string;
  /** the market had seen this idempotency key: what it says is its first answer to it, an error included */
  replayed?: boolean;
  /** refused by our own gate: the market was never asked */
  here?: boolean;
}

export interface MarketTools {
  list(): ToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<Answer>;
}

/** A tool that asks for an idempotency key changes something; every other one only reads. */
export const isWrite = (t: ToolDef | undefined): boolean => Boolean((t?.inputSchema.properties as Record<string, unknown> | undefined)?.idempotency_key);

/** The tools that tell this market from any other. */
const SIGNS = ["crm_list_leads", "world_channel_send", "crm_record_opt_out"];
export const isSimHours = (tools: ToolDef[]): boolean => SIGNS.every((n) => tools.some((t) => t.name === n));

const OUT_FOR_NOW = /unavailable|outage|overloaded|rate.?limit|too many|timed?.?out|fetch failed|econn|socket|network|\b(429|5\d\d)\b|try (again|later)/i;
export const isOutage = (error: string | undefined): boolean => Boolean(error && OUT_FOR_NOW.test(error));
/**
 * A simulated person takes their time to answer, and Sim Hours holds every other
 * call of the run until they have. So a question is asked once, and any other call
 * is given the time to wait behind it.
 */
const SLOW = /^ask_/;
const STILL_OUT_MS = 45_000;
const rec = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** {ok, data: {status, response, tool}, error} → what matters of it. A tool outside the client's systems answers with its data alone. */
export function unwrap(payload: unknown): Answer {
  const p = rec(payload);
  if (!p) return { ok: true, response: { text: String(payload ?? "") } };
  const err = rec(p.error);
  if (p.ok === false || err) return { ok: false, response: err ?? {}, error: [err?.code, err?.message].filter(Boolean).join(": ") || String(p.error ?? "refused") };
  const data = rec(p.data) ?? p;
  const response = rec(data.response) ?? data;
  const replayed = data.replayed === true ? { replayed: true } : {};
  if (data.status === "error" || (typeof response.error === "string" && response.error)) return { ok: false, response, error: [response.error ?? response.code ?? "refused", response.detail].filter(Boolean).join(": "), ...replayed };
  return { ok: true, response, ...replayed };
}

export class HttpMarket implements MarketTools {
  private client: Client | undefined;
  private tools: ToolDef[] = [];

  constructor(private readonly url: string, private readonly token: string, private readonly waits = [500, 1_500, 4_000]) {}

  list(): ToolDef[] {
    return this.tools;
  }

  async open(): Promise<ToolDef[]> {
    const client = new Client({ name: "atlas-operator", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers: { authorization: `Bearer ${this.token}` } } }));
    this.client = client;
    this.tools = (await client.listTools()).tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> }));
    return this.tools;
  }

  /** the parts of the market (crm, calendar, …) that were out a moment ago: who asks again so soon is told so at once, and does not wait through every try */
  private readonly outAt = new Map<string, number>();

  /** One call, tried again while the service is out: every write carries its idempotency key, so a repeat changes nothing. */
  async call(name: string, args: Record<string, unknown>): Promise<Answer> {
    const part = name.split("_")[0]!;
    const known = Date.now() - (this.outAt.get(part) ?? 0) < STILL_OUT_MS;
    for (let attempt = 0; ; attempt++) {
      const answer = await this.once(name, args);
      if (answer.ok) this.outAt.delete(part);
      if (answer.ok) debug("market_call", { tool: name, args, result: answer.response });
      else problem("market_call_failed", answer.error, { tool: name, args, attempt: attempt + 1 });
      const tries = SLOW.test(name) || known ? 0 : /timed? ?out/i.test(answer.error ?? "") ? 1 : this.waits.length;
      if (answer.ok || answer.replayed || !isOutage(answer.error) || attempt >= tries) {
        if (!answer.ok && isOutage(answer.error) && !SLOW.test(name)) this.outAt.set(part, Date.now());
        return answer;
      }
      await sleep(this.waits[attempt]!);
    }
  }

  private async once(name: string, args: Record<string, unknown>): Promise<Answer> {
    try {
      if (!this.client) await this.open();
      const r = (await this.client!.callTool({ name, arguments: args }, undefined, { timeout: SLOW.test(name) ? 40_000 : 50_000 })) as { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown };
      const text = r.content?.map((c) => c.text ?? "").join("") ?? "";
      let payload: unknown = r.structuredContent;
      if (payload === undefined) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
        }
      }
      const answer = unwrap(payload);
      return r.isError && answer.ok ? { ok: false, response: answer.response, error: text.slice(0, 300) || "refused" } : answer;
    } catch (error) {
      this.client = undefined; // the next try makes a new connection
      return { ok: false, response: {}, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async close(): Promise<void> {
    await this.client?.close().catch(() => undefined);
  }
}
