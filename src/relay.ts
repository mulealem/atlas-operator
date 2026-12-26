import fs from "node:fs";
import path from "node:path";
import { causeOf, debug, problem, within } from "./debug-log.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/**
 * The Sim Hours Relay worker: the system connects out and long-polls the relay,
 * so it needs no public address. An item is `health` (describe), `call` (one of
 * the contract's tools), `probe` or `webhook`; each is acknowledged as soon as
 * it is taken, answered once, and recorded — in and out — in the ledger.
 *
 * The relay key is read at run time from the environment (never printed, never
 * written anywhere). Only one worker may hold a key at a time.
 */

export interface RelayItem {
  message_id?: string;
  /** the run it belongs to; Sim Hours leaves it empty on the items of a contract check */
  run_id?: string | null;
  messageId?: string;
  id?: string;
  kind?: string;
  item_kind?: string;
  tool?: string;
  name?: string;
  args?: unknown;
  arguments?: unknown;
  input?: unknown;
  params?: unknown;
  call?: Record<string, unknown>;
  request?: Record<string, unknown> | string;
  type?: string;
  event_type?: string;
  body?: unknown;
  data?: unknown;
  payload?: unknown;
  url?: string;
  endpoint_url?: string;
  webhook_id?: string;
  sent_at?: string;
  deadline?: string;
  deadline_ms?: number;
}

export interface RelayHandler {
  /** one item of the inbox, after it was acknowledged */
  handle(item: RelayItem, kind: string): Promise<Record<string, unknown>>;
}

export interface RelayOptions {
  url: string;
  key: string;
  handler: RelayHandler;
  ledgerDir: string;
  waitSeconds?: number;
  /** how long a `deliver` item may take before the worker answers "queued" (the event is already claimed and durable) */
  deliverWaitMs?: number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const TRANSIENT = /fetch failed|500|502|503|504|service_unavailable|internal|server is busy|timed?\s*out|econn|socket hang up|ECONNRESET|ETIMEDOUT/i;
/** the relay no longer knows this connection: nothing was taken in, and a new connection will do */
const FORGOTTEN = /session (id )?(was )?(not found|expired|unknown|invalid|terminated)|(unknown|invalid|expired|no( valid)?|missing) (mcp )?session|not connected|connection closed/i;

class RelayConnection {
  private readonly client: Client;
  private toolNames = new Set<string>();

  private constructor(private readonly opts: RelayOptions, client: Client) {
    this.client = client;
  }

  static async connect(opts: RelayOptions): Promise<RelayConnection> {
    const mcp = new Client({ name: "atlas-operator", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(opts.url), { requestInit: { headers: { Authorization: `Bearer ${opts.key}` } } }));
    const conn = new RelayConnection(opts, mcp);
    conn.toolNames = new Set((await mcp.listTools()).tools.map((t) => t.name));
    return conn;
  }

  tools(): string[] {
    return [...this.toolNames];
  }

  has(name: string): boolean {
    return this.toolNames.has(name);
  }

  async call(name: string, args: Record<string, unknown>, timeoutMs = 40_000): Promise<unknown> {
    const result = (await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs })) as { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };
    const text = result.content?.find((block) => block.type === "text")?.text ?? "";
    if (result.isError) throw new Error(text || `relay ${name} failed`);
    if (result.structuredContent !== undefined) return result.structuredContent;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }
}

/** What went wrong, with what lay behind it: "fetch failed" alone does not say whether the address, the name or the network was at fault. */
function said(error: unknown): string {
  const cause = causeOf(error);
  return `${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause})` : ""}`;
}

export class RelayWorker {
  private stopped = false;
  private connection: RelayConnection | undefined;
  /** control items run one after another, in arrival order; an event runs after the controls that came before it */
  private control: Promise<void> = Promise.resolve();

  constructor(private readonly opts: RelayOptions) {}

  async run(signal?: AbortSignal): Promise<void> {
    const log = this.opts.log ?? (() => undefined);
    let backoff = 1_500;
    const connect = async (): Promise<void> => {
      backoff = 1_500;
      while (!this.stopped && signal?.aborted !== true) {
        try {
          this.connection = await RelayConnection.connect(this.opts);
          log("relay_listening", { relay_url: this.opts.url, tools: this.connection.tools() });
          return;
        } catch (error) {
          log("relay_connect_error", { error: said(error) });
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    };
    await connect();
    if (!this.connection) return;
    let failures = 0;
    const wait = Math.max(0, Math.min(25, this.opts.waitSeconds ?? 20));
    const inFlight = new Set<Promise<void>>();
    this.control = Promise.resolve();
    // A poll never rejects: an error is an outcome the loop reads, so a poll cut short by the connection closing is not an unhandled rejection.
    type Polled = { ok: true; value: unknown } | { ok: false; error: unknown };
    let poll: Promise<Polled> | undefined;
    const startPoll = (): void => {
      poll = this.connection!.call("endpoint_inbox_next", { wait_s: wait }, (wait + 20) * 1000).then(
        (value): Polled => ({ ok: true, value }),
        (error: unknown): Polled => ({ ok: false, error }),
      );
    };
    startPoll();
    while (!this.stopped && signal?.aborted !== true) {
      const current = poll;
      if (!current) {
        startPoll();
        continue;
      }
      const result = await current;
      if (!result.ok) {
        if (this.stopped || signal?.aborted) break;
        log("relay_poll_error", { error: said(result.error) });
        await sleep(Math.min(1_500 * 2 ** failures, 15_000));
        // The same connection is tried once more; after that the relay may have forgotten it, so a new one is made.
        failures += 1;
        if (failures >= 2) {
          const old: RelayConnection | undefined = this.connection;
          await connect();
          if (old && old !== this.connection) void old.close();
        }
        startPoll();
        continue;
      }
      failures = 0;
      const polled = result.value;
      startPoll(); // the next poll waits while this item is worked on
      for (const item of extractItems(polled)) {
        // start_session must open the session before an event of the same batch is claimed; two events never wait for each other,
        // and a stop is never held behind a slow turn
        const kind = String(item.kind ?? item.item_kind ?? "").toLowerCase();
        const isEvent = kind === "webhook" || kind === "event" || extractTool(item).toLowerCase() === "deliver";
        const run = (): Promise<void> => this.handle(item).catch((error: unknown) => log("relay_item_error", { error: said(error) }));
        const task = isEvent ? this.control.then(run) : (this.control = this.control.then(run));
        inFlight.add(task);
        void task.then(() => inFlight.delete(task));
      }
    }
    await Promise.allSettled([...inFlight]);
    if (poll) await Promise.race([poll, sleep(500)]);
    await this.connection?.close();
  }

  stop(): void {
    this.stopped = true;
  }

  private record(direction: "in" | "out", body: unknown): void {
    try {
      fs.mkdirSync(this.opts.ledgerDir, { recursive: true });
      fs.appendFileSync(path.join(this.opts.ledgerDir, "simhours-items.jsonl"), JSON.stringify({ at: new Date().toISOString(), direction, ...(redact(body && typeof body === "object" ? body : { body }) as Record<string, unknown>) }) + "\n", { mode: 0o600 });
    } catch {
      // the ledger is for the record; it never stops the work
    }
  }

  private async handle(item: RelayItem): Promise<void> {
    const messageId = String(item.message_id ?? item.messageId ?? item.id ?? "");
    const kind = String(item.kind ?? item.item_kind ?? "").toLowerCase();
    if (!messageId) return problem("item_without_id", "an item without a message id cannot be answered", { kind, item });
    const tool = extractTool(item);
    const eventId = extractArgs(item).event_id;
    await within({ item: messageId, ...(typeof eventId === "string" ? { event_id: eventId } : {}) }, () => this.work(item, messageId, kind, tool));
  }

  private async work(item: RelayItem, messageId: string, kind: string, tool: string): Promise<void> {
    const started = Date.now();
    debug("item_in", { kind, tool, args: tool === "start_session" ? Object.keys(extractArgs(item)) : extractArgs(item), deadline: item.deadline ?? item.deadline_ms });
    this.record("in", { message_id: messageId, kind, ...(tool ? { tool } : {}), args: extractArgs(item), item });
    // Acknowledge at once: the item is ours, whatever happens next.
    if (this.connection?.has("endpoint_inbox_ack")) {
      this.connection.call("endpoint_inbox_ack", { message_id: messageId }).catch((error: unknown) => this.log("relay_ack_error", { message_id: messageId, error: said(error) }));
    }
    let reply: { output?: unknown; error?: string };
    try {
      reply = { output: await this.opts.handler.handle(item, kind) };
    } catch (error) {
      problem("item_failed", error, { kind, tool });
      reply = { error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) };
    }
    debug("item_answered", { tool, ms: Date.now() - started, answer: tool === "deliver" || reply.error !== undefined ? reply : "(see ledger/simhours-items.jsonl)" });
    await this.reply(messageId, reply);
  }

  private async reply(messageId: string, body: { output?: unknown; error?: string }): Promise<void> {
    if (!this.connection?.has("endpoint_reply")) return;
    const args: Record<string, unknown> = { message_id: messageId };
    if (body.error !== undefined) {
      const code = /^([a-z][a-z0-9_.]{0,63})/.exec(body.error)?.[1] ?? "relay_item_error";
      args.error = { code, message: body.error.slice(0, 480) };
    } else {
      args.output = body.output ?? {};
    }
    this.record("out", { message_id: messageId, reply: args });
    // A reply lost to a brief relay hiccup becomes an endpoint_timeout on Sim Hours: retry the transient ones.
    // A connection the relay has forgotten is made anew by the polling loop: the answer waits for that one and is sent again.
    const delays = [250, 600, 1_200, 2_000, 4_000, 6_000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        await this.connection!.call("endpoint_reply", args); // the current connection: it may have been made anew meanwhile
        return;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (!(TRANSIENT.test(message) || FORGOTTEN.test(message)) || attempt === delays.length) break;
        await sleep(delays[attempt]!);
      }
    }
    this.log("relay_reply_error", { message_id: messageId, error: said(lastError) });
  }

  private log(event: string, fields: Record<string, unknown>): void {
    this.opts.log?.(event, fields);
  }
}

/** The contract tool an item names: `tool`, `name`, or the call's own `tool`/`name`. */
export function extractTool(item: RelayItem): string {
  const call = item.call && typeof item.call === "object" ? item.call : {};
  const name = item.tool ?? item.name ?? call.tool ?? call.name;
  return typeof name === "string" ? name.trim() : "";
}

/** The item's arguments, wherever they sit. */
export function extractArgs(item: RelayItem): Record<string, unknown> {
  const call = item.call && typeof item.call === "object" ? item.call : {};
  for (const candidate of [item.args, item.arguments, item.input, item.params, call.args, call.arguments, call.input, call.params]) {
    const parsed = asRecord(candidate);
    if (parsed) return parsed;
  }
  return {};
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function extractItems(result: unknown): RelayItem[] {
  if (result === undefined || result === null) return [];
  const isItem = (value: unknown): value is RelayItem => typeof value === "object" && value !== null;
  if (Array.isArray(result)) return result.filter(isItem);
  if (typeof result !== "object") return [];
  const record = result as Record<string, unknown>;
  for (const key of ["items", "messages", "inbox"]) if (Array.isArray(record[key])) return (record[key] as unknown[]).filter(isItem);
  // The Sim Hours relay answers {item: {...}} for one item and {item: null} when the inbox is empty.
  if (record.item && typeof record.item === "object" && !Array.isArray(record.item)) return [record.item as RelayItem];
  if (typeof record.message_id === "string" || typeof record.messageId === "string") return [record as RelayItem];
  return [];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Nothing that looks like a key travels in the ledger's copy of a reply. */
function redact(value: unknown): unknown {
  if (typeof value === "string") return /^[\w-]{32,}$/.test(value) && !/^[a-f0-9-]{36}$/.test(value) ? "<redacted>" : value;
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, /token|secret|key|authorization/i.test(k) ? "<redacted>" : redact(v)]));
  return value;
}
