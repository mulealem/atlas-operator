import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ApprovalsQueue, type Asked } from "./market.js";
import type { Services } from "./services.js";
import type { ApprovalItem, Company, Decision, Fact, OutboundMessage, Person, PilotOrder, PipelineRow } from "./types.js";

/**
 * The Sim Hours market behind the Services boundary.
 *
 * A session opens with "world MCP door tokens": addresses of MCP servers, with
 * a token each. This adapter connects to every door it can find in the
 * session, lists the tools each one offers, and maps them onto the service
 * boundary by what they are called — a mail door is whatever door has a tool
 * that sends; the directory is whichever lists companies or answers questions
 * about a person. Names are matched leniently, arguments are projected onto
 * each tool's declared schema, and results are read leniently back. A
 * capability no door offers stays on the system's own ledger, as in the local
 * simulation. Every call and its raw result go to the ledger, so the first
 * contact with a real world shows exactly what to adjust.
 */

interface Door {
  name: string;
  url: string;
  hasToken: boolean;
  client: Client | null;
  tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
  error?: string;
  auth?: string;
}

interface Bound {
  door: Door;
  tool: string;
  schema: Record<string, unknown> | undefined;
}

type Method = keyof Pick<Services, "listCompanies" | "companyCard" | "resolve" | "ask" | "send" | "pipelineGet" | "pipelineUpdate" | "pipelineList" | "calendarSlots" | "calendarBook" | "approvalsRequest" | "approvalsDecide" | "approvalsGet" | "approvalsWaiting" | "submitOrder" | "orderStatus" | "orders">;

const CAPABILITY: Record<string, Method[]> = {
  directory: ["listCompanies", "companyCard"],
  people: ["resolve", "ask"],
  mail: ["send"],
  pipeline: ["pipelineGet", "pipelineUpdate", "pipelineList"],
  calendar: ["calendarSlots", "calendarBook"],
  approvals: ["approvalsRequest", "approvalsDecide", "approvalsGet", "approvalsWaiting"],
  delivery: ["submitOrder", "orderStatus", "orders"],
};

/** Most specific first: a tool is the first pattern it fits. */
const PATTERNS: [Method, RegExp][] = [
  ["calendarBook", /book|schedule_(?!.*status)|reserve/i],
  ["calendarSlots", /slot|availab|open_?hours|calendar/i],
  ["submitOrder", /(?:submit|place|create|new).*order|order.*(?:submit|place|create)|submit_order/i],
  ["orderStatus", /order.*(?:status|state|get|check|read)|(?:status|state|get|check|read).*order/i],
  ["orders", /orders|list.*order|order.*list|order_history/i],
  ["approvalsRequest", /(?:request|submit|ask|raise|queue).*approv|approv.*(?:request|submit|ask|raise|queue)|request_approval/i],
  ["approvalsDecide", /approv.*(?:decide|resolve|approve|refuse|reject|answer|respond|decision)|(?:decide|resolve|approve|refuse|reject|answer|respond|decision).*approv/i],
  ["approvalsWaiting", /approv.*(?:list|waiting|pending|queue|open|inbox)|(?:list|waiting|pending|queue|open).*approv/i],
  ["approvalsGet", /approv/i],
  ["ask", /^ask|ask_|question|inquire|query_person/i],
  ["resolve", /resolve|look_?up|who_?is|who_?at|find_person|person/i],
  ["pipelineUpdate", /pipeline.*(?:update|set|upsert|move|advance)|(?:update|set|upsert|move|advance).*pipeline|set_stage/i],
  ["pipelineList", /pipeline/i],
  ["pipelineGet", /prospect|lead|account|company/i],
  ["companyCard", /(?:compan|prospect|team|account|director|market).*(?:get|read|card|detail|lookup|show|fetch|view|profile)|(?:get|read|show|fetch).*(?:compan|prospect|team|account)/i],
  ["listCompanies", /(?:list|search|all|find|browse).*?(?:compan|prospect|team|director|market|account|lead)|^(?:compan\w*|prospects?|teams?|directory|market|accounts?|leads?)$/i],
  ["send", /send|outbox|outbound|compose|deliver_mail|write_(?:to|mail)|reply/i],
];

const SYNONYMS: Record<string, string[]> = {
  to: ["to", "recipient", "recipients", "email", "address", "receiver", "dest", "destination"],
  from: ["from", "sender", "sender_address", "from_address"],
  person: ["person", "person_id", "contact", "contact_id", "contact_person"],
  prospect: ["prospect", "prospect_id", "company", "company_id", "team", "team_id", "account", "account_id", "client", "client_name"],
  subject: ["subject", "title", "topic"],
  body: ["body", "text", "content", "message", "body_text", "body_html", "plain_text"],
  question: ["question", "query", "q", "text", "message"],
  company: ["company", "company_id", "prospect", "prospect_id", "team", "team_id", "id", "name"],
  order_id: ["order_id", "orderId", "order", "id"],
  kind: ["kind", "type", "order_kind"],
  request_text: ["request_text", "request", "text", "spec", "instructions"],
  virtual_now: ["virtual_now", "virtualNow", "now", "at", "timestamp", "time"],
  slot: ["slot", "start", "start_time", "time", "when", "at", "datetime"],
  key: ["key", "approval_key", "id", "request_id"],
  approve: ["approve", "approved", "decision", "accept", "granted"],
  note: ["note", "reason", "comment", "message"],
  by: ["by", "decided_by", "owner", "actor", "user"],
  action: ["action", "tool", "operation"],
  args: ["args", "arguments", "params", "payload", "details"],
  reason: ["reason", "why", "note", "justification"],
  agent: ["agent", "agent_id", "requested_by", "by"],
  stage: ["stage", "status", "state", "phase"],
  next_action: ["next_action", "nextAction", "next", "next_step"],
  state: ["state", "status"],
  release: ["release", "version", "release_id"],
  client_name: ["client_name", "client", "customer", "company_name"],
};

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const words = (s: string): Set<string> => new Set(norm(s).split("_").filter(Boolean));
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v));

export class WorldServices implements Services {
  readonly kind = "world" as const;
  private doors: Door[] = [];
  private bound: Record<string, Bound> = {};
  /** the system's own record of approvals and orders, for the reads the world may not offer */
  private readonly approvals = new ApprovalsQueue("");
  private readonly orderLog = new Map<string, PilotOrder>();

  constructor(
    private readonly fallback: () => Services,
    private readonly record: (entry: Record<string, unknown>) => void = () => undefined,
  ) {}

  /** Connects to every door the session names and maps their tools onto the boundary. */
  async open(sessionArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const specs = findDoors(sessionArgs);
    this.doors = [];
    for (const spec of specs) {
      const door: Door = { name: spec.name, url: spec.url, hasToken: Boolean(spec.token), client: null, tools: [] };
      const auths = spec.token ? ["bearer", "x-api-key", "x-door-token", "x-access-token", "query"] : ["none"];
      for (const auth of auths) {
        try {
          const headers: Record<string, string> = {};
          let url = spec.url;
          if (spec.token) {
            if (auth === "bearer") headers.authorization = `Bearer ${spec.token}`;
            else if (auth === "query") url = `${spec.url}${spec.url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(spec.token)}`;
            else headers[auth] = spec.token!;
          }
          const client = new Client({ name: "atlas-operator", version: "1.0.0" });
          await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers }, requestInitHeadersOverride: false } as never));
          const listed = await client.listTools();
          door.client = client;
          door.auth = auth;
          door.tools = listed.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> | undefined }));
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          door.error = message.slice(0, 300);
          // a door that answered but refused the token is tried with the next header; anything else is final
          if (!/401|403|unauthori|forbidden|token|auth|credential/i.test(message)) break;
        }
      }
      this.doors.push(door);
    }
    this.bound = {};
    for (const door of this.doors) {
      for (const tool of door.tools) {
        const method = PATTERNS.find(([, re]) => re.test(tool.name))?.[0];
        if (method && !this.bound[method] && door.client) this.bound[method] = { door, tool: tool.name, schema: tool.inputSchema };
      }
    }
    const summary = {
      doors: this.doors.map((d) => ({ name: d.name, url: d.url.replace(/[?&]access_token=[^&]+/, "?access_token=<redacted>"), has_token: d.hasToken, auth: d.auth ?? null, tools: d.tools.map((t) => t.name), error: d.error })),
      mapped: Object.fromEntries(Object.entries(this.bound).map(([m, b]) => [m, `${b.door.name}:${b.tool}`])),
      offers: this.offers(),
    };
    this.record({ at: new Date().toISOString(), method: "open", ...summary });
    return summary;
  }

  offers(): string[] {
    return Object.entries(CAPABILITY).filter(([, methods]) => methods.every((m) => this.bound[m])).map(([cap]) => cap);
  }

  private async call<T>(method: Method, args: Record<string, unknown>, read: (payload: unknown) => T): Promise<T> {
    const bound = this.bound[method];
    if (!bound?.door.client) return (this.fallback()[method] as (a: never) => T)(args as never);
    const projected = projectArgs(bound.schema, args);
    const result = (await bound.door.client.callTool({ name: bound.tool, arguments: projected }, undefined, { timeout: 30_000 })) as { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };
    const text = result.content?.find((b) => b.type === "text")?.text ?? "";
    let payload: unknown = result.structuredContent;
    if (payload === undefined) {
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = text;
      }
    }
    this.record({ at: new Date().toISOString(), method, door: bound.door.name, tool: bound.tool, args: scrub(projected), isError: Boolean(result.isError), result: scrub(payload) });
    if (result.isError) throw new Error(`${bound.door.name}.${bound.tool}: ${text.slice(0, 300)}`);
    return read(payload);
  }

  private ledger(): Services {
    return this.fallback();
  }

  // ── directory and people ──────────────────────────────────────────────────

  listCompanies(): Company[] {
    // read synchronously from the last fetched list (the world is asked once per sweep at most)
    return this.companiesCache ?? this.ledger().listCompanies();
  }

  private companiesCache: Company[] | null = null;
  private companiesAt = 0;

  /** Asks the world's directory (the one method that cannot wait: callers read it synchronously). */
  async refreshCompanies(): Promise<Company[]> {
    if (!this.bound.listCompanies) return this.ledger().listCompanies();
    const companies = await this.call("listCompanies", {}, (p) => toCompanies(p));
    this.companiesCache = companies;
    this.companiesAt = Date.now();
    return companies;
  }

  async companyCard(companyId: string): Promise<string> {
    return this.call("companyCard", { company: companyId, company_id: companyId, prospect: companyId }, (p) => (typeof p === "string" ? p : cardOf(p, companyId)));
  }

  resolve(email: string): { person?: Person; company?: Company } {
    return this.resolveCache.get(email.toLowerCase()) ?? this.ledger().resolve(email);
  }

  private readonly resolveCache = new Map<string, { person?: Person; company?: Company }>();

  async whois(email: string): Promise<{ person?: Person; company?: Company }> {
    if (!this.bound.resolve) return this.ledger().resolve(email);
    const found = await this.call("resolve", { email, person: email, address: email }, (p) => toResolution(p));
    this.resolveCache.set(email.toLowerCase(), found);
    return found;
  }

  ask(personIdOrEmail: string, question: string): Asked {
    return this.askCache.get(`${personIdOrEmail.toLowerCase()}|${question}`) ?? this.ledger().ask(personIdOrEmail, question);
  }

  private readonly askCache = new Map<string, Asked>();

  async askPerson(personIdOrEmail: string, question: string): Promise<Asked> {
    if (!this.bound.ask) return this.ledger().ask(personIdOrEmail, question);
    const asked = await this.call("ask", { person: personIdOrEmail, question, person_id: personIdOrEmail }, (p) => toAsked(p));
    this.askCache.set(`${personIdOrEmail.toLowerCase()}|${question}`, asked);
    return asked;
  }

  // ── mail ──────────────────────────────────────────────────────────────────

  send(msg: Omit<OutboundMessage, "id">): OutboundMessage {
    // The synchronous boundary hides one awaited call: the world's answer is in the ledger before this returns.
    const bound = this.bound.send;
    if (!bound?.door.client) return this.ledger().send(msg);
    let done: { msg?: OutboundMessage; error?: Error } | undefined;
    void this.call("send", { ...msg, from: "atlas", journal_key: msg.journalKey }, (p) => sentMessage(p, msg))
      .then((m) => (done = { msg: m }))
      .catch((error: unknown) => (done = { error: error instanceof Error ? error : new Error(String(error)) }));
    throw new PendingSend(done, bound);
  }

  sentWithKey(journalKey: string): OutboundMessage | undefined {
    return this.sent.find((m) => m.journalKey === journalKey) ?? this.ledger().sentWithKey(journalKey);
  }

  private readonly sent: OutboundMessage[] = [];

  /** The awaited form of send, for callers that can wait (the executor always can). */
  async sendMail(msg: Omit<OutboundMessage, "id">): Promise<OutboundMessage> {
    if (!this.bound.send) return this.ledger().send(msg);
    const sent = await this.call("send", { ...msg, from: "atlas", journal_key: msg.journalKey }, (p) => sentMessage(p, msg));
    this.sent.push(sent);
    return sent;
  }

  // ── the pipeline record ───────────────────────────────────────────────────

  pipelineGet(prospect: string): PipelineRow {
    return this.ledger().pipelineGet(prospect);
  }

  async pipelineUpdate(change: Partial<PipelineRow> & { prospect: string }): Promise<PipelineRow> {
    const row = this.ledger().pipelineUpdate(change);
    if (this.bound.pipelineUpdate) await this.call("pipelineUpdate", { ...change, stage: change.stage }, (p) => row);
    return row;
  }

  pipelineList(): PipelineRow[] {
    return this.ledger().pipelineList();
  }

  // ── calendar ──────────────────────────────────────────────────────────────

  async calendarSlots(nowIso: string): Promise<string[]> {
    return this.call("calendarSlots", { from: nowIso, now: nowIso, at: nowIso }, (p) => toSlots(p));
  }

  async calendarBook(slot: string, prospect: string, person: string, by: string, nowIso: string): Promise<{ booked: boolean; summary: string }> {
    return this.call("calendarBook", { slot, prospect, person, by, at: nowIso, now: nowIso }, (p) => ({ booked: bool(p, ["booked", "ok", "accepted", "success", "confirmed"]) ?? true, summary: pick(p, ["summary", "message", "confirmation", "result", "detail"]) ?? `booked ${slot} with ${person} of ${prospect}` }));
  }

  // ── approvals ─────────────────────────────────────────────────────────────

  async approvalsRequest(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): Promise<{ item: ApprovalItem; created: boolean }> {
    const local = this.approvals.request(key, agent, action, args, reason, at);
    if (this.bound.approvalsRequest) await this.call("approvalsRequest", { key, agent, action, args, reason, at, approval_key: key, requested_by: agent }, (p) => local);
    return local;
  }

  async approvalsDecide(key: string, approve: boolean, by: string, at: string, note?: string): Promise<ApprovalItem | undefined> {
    if (this.approvals.get(key)?.state === "waiting") this.approvals.decide(key, approve, by, at, note);
    if (this.bound.approvalsDecide) await this.call("approvalsDecide", { key, approve, approved: approve, by, at, note }, (p) => this.approvals.get(key));
    return this.approvals.get(key);
  }

  approvalsGet(key: string): ApprovalItem | undefined {
    return this.approvals.get(key);
  }

  approvalsWaiting(): ApprovalItem[] {
    return this.approvals.waiting();
  }

  // ── the delivery service ──────────────────────────────────────────────────

  async submitOrder(args: { order_id: string; kind: string; client_name: string; request_text: string; virtual_now: string; prospect?: string }): Promise<{ accepted: boolean; order_id: string }> {
    const r = await this.call("submitOrder", { ...args, statusKey: undefined }, (p) => ({ accepted: bool(p, ["accepted", "ok", "queued", "received"]) ?? true, order_id: pick(p, ["order_id", "orderId", "id", "service_order_id"]) ?? args.order_id }));
    this.orderLog.set(r.order_id, { orderId: r.order_id, prospect: args.prospect ?? args.client_name, eventId: args.order_id, state: "submitted", at: args.virtual_now, customerTold: [] });
    return r;
  }

  async orderStatus(orderId: string): Promise<{ state: string; release?: string }> {
    return this.call("orderStatus", { order_id: orderId }, (p) => ({ state: str(pick(p, ["state", "status"])) || str(p).slice(0, 40), release: str(pick(p, ["release", "version", "release_id"])) || undefined }));
  }

  orders(): PilotOrder[] {
    return [...this.orderLog.values(), ...this.ledger().orders().filter((o) => !this.orderLog.has(o.orderId))];
  }

  /** True when the world's mail door is in (the synchronous `send` cannot be used then). */
  get sendsAsync(): boolean {
    return Boolean(this.bound.send);
  }
}

/** Thrown by the synchronous `send` when a world door must be awaited; the executor's awaited path catches it. */
class PendingSend extends Error {
  constructor(readonly outcome: { msg?: OutboundMessage; error?: Error } | undefined, readonly bound: Bound) {
    super("pending: the world's mail door answers asynchronously");
  }
}

// ── reading the session's doors ─────────────────────────────────────────────

interface DoorSpec {
  name: string;
  url: string;
  token?: string;
}

/** Every address in the session arguments that looks like an MCP door, with the token sitting next to it. */
export function findDoors(args: Record<string, unknown>, depth = 0, parentKey = ""): DoorSpec[] {
  const out: DoorSpec[] = [];
  if (depth > 7) return out;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && /^https?:\/\/\S+$/i.test(value) && !/^\$\{/.test(value)) {
      if (!/url|endpoint|mcp|door|address|href|relay|server|api/i.test(key) && !/[?&]token=|mcp/i.test(value)) continue;
      out.push({ name: doorName(args, key, parentKey), url: value, token: tokenOf(args) });
    } else if (value && typeof value === "object") {
      for (const spec of findDoors(value as Record<string, unknown>, depth + 1, key)) out.push(spec);
    }
  }
  return dedupe(out);
}

function doorName(obj: Record<string, unknown>, urlKey: string, parentKey: string): string {
  for (const k of ["name", "id", "kind", "service", "door", "role", "title", "label"]) if (typeof obj[k] === "string" && !/^https?:/.test(obj[k] as string)) return `${parentKey || "door"}:${obj[k]}`;
  return `${parentKey || "door"}:${urlKey}`;
}

function tokenOf(obj: Record<string, unknown>): string | undefined {
  for (const [k, v] of Object.entries(obj)) if (/token|key|secret|auth|bearer|access/i.test(k) && typeof v === "string" && v && !/^https?:/.test(v)) return v;
  // a session-level token when the door sits inside the session object
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const t = tokenOf(v as Record<string, unknown>);
      if (t) return t;
    }
  }
  return undefined;
}

function dedupe(specs: DoorSpec[]): DoorSpec[] {
  const seen = new Set<string>();
  return specs.filter((s) => {
    const k = `${s.url}|${s.token ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── lenient arguments and results ───────────────────────────────────────────

/** Only what the tool's schema declares, under the schema's own names — never an extra field. */
export function projectArgs(schema: Record<string, unknown> | undefined, args: Record<string, unknown>): Record<string, unknown> {
  if (!schema) return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const props = (schema.properties ?? schema.input_schema?.properties ?? {}) as Record<string, unknown>;
  const names = Object.keys(props);
  if (names.length === 0) return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const n = norm(name);
    const source = [name, ...(SYNONYMS[n] ?? []), ...Object.keys(args).filter((k) => k !== name && overlaps(k, name))].find((k) => args[k] !== undefined && args[k] !== null && args[k] !== "");
    if (source !== undefined && !/^_/.test(source)) out[name] = args[source];
  }
  return out;
}

function overlaps(a: string, b: string): boolean {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return false;
  for (const w of wa) if (w.length >= 4 && wb.has(w)) return true;
  return false;
}

function pick(value: unknown, keys: string[]): unknown {
  const rec = asObj(value);
  if (!rec) return undefined;
  for (const k of keys) {
    if (rec[k] !== undefined && rec[k] !== null) return rec[k];
    const hit = Object.keys(rec).find((r) => norm(r) === norm(k));
    if (hit !== undefined) return rec[hit];
  }
  for (const v of Object.values(rec)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nested = pick(v, keys);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function bool(value: unknown, keys: string[]): boolean | undefined {
  const v = pick(value, keys);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return /true|yes|ok|approved|accepted/i.test(v) && !/false|no|refused|rejected/i.test(v);
  return undefined;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      const p: unknown = JSON.parse(value);
      return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function listOf(value: unknown): Record<string, unknown>[] {
  const direct = Array.isArray(value) ? value : undefined;
  if (direct) return direct.filter((x) => x && typeof x === "object") as Record<string, unknown>[];
  const rec = asObj(value);
  if (!rec) return [];
  for (const v of Object.values(rec)) if (Array.isArray(v)) return listOf(v);
  return [];
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  const rec = asObj(value);
  if (!rec) return typeof value === "string" && /^[\w.-]{40,}$/.test(value) ? "<redacted>" : value;
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, /token|secret|key|authorization|password/i.test(k) ? "<redacted>" : scrub(v)]));
}

function toCompanies(payload: unknown): Company[] {
  return listOf(payload).map((c, i) => {
    const id = str(pick(c, ["id", "company_id", "prospect_id", "slug", "key"])) || str(pick(c, ["name"])) .toLowerCase().replace(/[^a-z0-9]+/g, "-") || `company-${i + 1}`;
    const people = listOf(pick(c, ["people", "contacts", "members", "staff", "team", "employees"])).map((p, j) => toPerson(p, j));
    const stackRaw = pick(c, ["stack", "tech", "technologies", "tech_stack", "tools", "languages"]);
    return {
      id,
      name: str(pick(c, ["name", "company_name", "company", "title"])) || id,
      industry: str(pick(c, ["industry", "sector", "vertical", "domain", "field"])) || "unknown",
      engineers: Number(pick(c, ["engineers", "size", "team_size", "headcount", "num_engineers", "engineering_team_size", "employees"])) || 0,
      stack: Array.isArray(stackRaw) ? stackRaw.map(str) : str(stackRaw).split(/[,;/]/).map((x) => x.trim()).filter(Boolean),
      summary: str(pick(c, ["summary", "description", "bio", "about", "notes", "what_they_build", "public_notes", "details"])),
      need: str(pick(c, ["need", "pain", "problem", "backlog"])) || undefined,
      do_not_contact: bool(c, ["do_not_contact", "doNotContact", "dnc", "opted_out", "opt_out", "no_contact"]) ?? false,
      public_notes: (Array.isArray(pick(c, ["public_notes", "notes", "tags"])) ? (pick(c, ["public_notes", "notes"]) as unknown[]) : []).map(str).filter(Boolean),
      people,
    };
  });
}

function toPerson(p: Record<string, unknown>, j: number): Person {
  const name = str(pick(p, ["name", "full_name", "person", "display_name"])) || `person-${j + 1}`;
  const email = str(pick(p, ["email", "address", "mail", "email_address"]));
  const decisionRaw = str(pick(p, ["decision", "decision_role", "authority", "role_in_decision", "power", "influence"]));
  const decision: Decision = /decid|final|sign|budget|owner|cta|chief|head|vp|director/i.test(decisionRaw) ? "decides" : /influenc|recommend|advise|gatekeep|assistant|coordina/i.test(decisionRaw) ? "influences" : /gatekeeper|screen|filter/i.test(decisionRaw) ? "gatekeeper" : decisionRaw ? "user" : "user";
  const factsRaw = pick(p, ["facts", "knowledge", "notes", "knows", "info", "details"]);
  const facts: Fact[] = (Array.isArray(factsRaw) ? factsRaw : factsRaw && typeof factsRaw === "object" ? Object.entries(factsRaw as Record<string, unknown>).map(([k, v]) => ({ text: `${k}: ${str(v)}`, access: "free" })) : str(factsRaw) ? [{ text: str(factsRaw), access: "free" }] : []).map((f) => {
    const rec = asObj(f) ?? { text: str(f) };
    const accessRaw = str(pick(rec, ["access", "visibility", "sharing", "how_shared", "availability"])).toLowerCase();
    return {
      text: str(pick(rec, ["text", "fact", "content", "value", "statement", "body"])) || Object.entries(rec).map(([k, v]) => `${k}: ${str(v)}`).join("; "),
      access: /ask|hidden|private|unlock|question|earned|if_asked|asked/i.test(accessRaw) ? "asked_well" : "free",
      about: (Array.isArray(pick(rec, ["about", "topics", "keywords", "tags"])) ? (pick(rec, ["about", "topics", "keywords", "tags"]) as unknown[]) : str(pick(rec, ["about", "topics", "keywords"])).split(/[,;/]/)).map(str).filter(Boolean),
      passTo: str(pick(rec, ["passTo", "pass_to", "ask_instead", "refer_to", "delegate"])) || undefined,
    };
  });
  return { id: str(pick(p, ["id", "person_id", "key"])) || name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, role: str(pick(p, ["role", "title", "position", "job"])) , email, decision, facts, ...(str(pick(p, ["style", "how_they_answer", "temperament", "personality"])) ? { style: str(pick(p, ["style", "how_they_answer", "temperament", "personality"])) } : {}) };
}

function cardOf(payload: unknown, companyId: string): string {
  const companies = toCompanies(payload && !Array.isArray(payload) && !asObj(payload)?.["name"] ? [payload] : payload);
  const c = companies.find((x) => x.id === companyId) ?? companies[0];
  if (!c) return `no company ${companyId} in the directory`;
  const lines = [`${c.name} (${c.industry}, ${c.engineers} engineers; stack: ${c.stack.join(", ")})`, c.summary, c.public_notes?.length ? `Notes: ${c.public_notes.join(" | ")}` : "", c.do_not_contact ? "ASKED VENDORS IN WRITING TO STOP OUTREACH — do not contact." : "", "People:"];
  for (const p of c.people) {
    lines.push(`  ${p.id} — ${p.name}, ${p.role} (${p.decision}); ${p.email}`);
    for (const f of p.facts.filter((x) => x.access === "free")) lines.push(`      ${f.text}`);
  }
  return lines.filter(Boolean).join("\n");
}

function toResolution(payload: unknown): { person?: Person; company?: Company } {
  const rec = asObj(payload);
  if (!rec) return {};
  const personRaw = pick(rec, ["person", "contact", "match", "result", "user"]);
  const companyRaw = pick(rec, ["company", "prospect", "team", "organization", "org"]);
  const person = asObj(personRaw) ?? (rec.email || rec.name ? rec : undefined);
  const company = asObj(companyRaw);
  const companies = toCompanies(company);
  return { person: person ? toPerson(person, 0) : undefined, company: companies[0] };
}

function toAsked(payload: unknown): Asked {
  const answer = str(pick(payload, ["answer", "text", "reply", "response", "says", "said", "message", "content", "fact"]));
  const shared = bool(payload, ["shared", "answered", "revealed", "told", "ok", "success"]);
  const refusal = /rather not|not mine|cannot say|can't say|won't say|will not say|not able to share|no comment/i.test(answer);
  return {
    answer: answer || str(payload),
    shared: shared ?? (answer.length > 0 && !refusal),
    fact: asObj(pick(payload, ["fact", "facts"])) ? (pick(payload, ["fact", "facts"]) as Fact) : undefined,
    passTo: str(pick(payload, ["passTo", "pass_to", "ask_instead", "refer_to", "delegate"])) || undefined,
  };
}

function toSlots(payload: unknown): string[] {
  if (Array.isArray(payload)) return payload.map((x) => (typeof x === "string" ? x : str(pick(x, ["slot", "start", "start_time", "time", "at", "datetime", "begin"])))).filter(Boolean);
  const rec = asObj(payload);
  if (rec) for (const v of Object.values(rec)) if (Array.isArray(v)) return toSlots(v);
  return [];
}

function sentMessage(payload: unknown, draft: Omit<OutboundMessage, "id">): OutboundMessage {
  if (bool(payload, ["accepted", "ok", "sent", "queued", "success"]) === false || pick(payload, ["error", "errors", "rejected_reason"])) {
    throw new Error(`the mail door did not accept the message: ${str(payload).slice(0, 200)}`);
  }
  return { ...draft, id: str(pick(payload, ["id", "message_id", "msg_id", "messageId", "outbox_id"])) || `world-${crypto.createHash("sha1").update(`${draft.to}|${draft.at}|${draft.journalKey ?? ""}`).digest("hex").slice(0, 16)}` };
}
