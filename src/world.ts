import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Asked } from "./market.js";
import type { Services } from "./services.js";
import type { ApprovalItem, Company, Decision, Fact, OutboundMessage, Person, PilotOrder, PipelineRow } from "./types.js";

/**
 * The Sim Hours market behind the Services boundary.
 *
 * A session opens with "world MCP door tokens": addresses of MCP servers, a
 * token each. This adapter connects to every door it can find in the session,
 * lists the tools each offers, and maps them onto the service boundary by what
 * they are called — the mail door is whichever door has a tool that sends, the
 * directory is whichever lists companies or answers a question about a person.
 * Arguments are projected onto each tool's declared schema (never an extra
 * field), results are read leniently back, and a capability no door offers
 * stays on the system's own ledger, exactly as in the local simulation. Every
 * call and its raw result go to the ledger, so the first contact with a real
 * world shows precisely what to adjust.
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

type Method = "listCompanies" | "companyCard" | "resolve" | "ask" | "send" | "pipelineUpdate" | "calendarSlots" | "calendarBook" | "approvalsRequest" | "approvalsDecide" | "submitOrder" | "orderStatus";

const CAPABILITY: Record<string, Method[]> = {
  directory: ["listCompanies", "companyCard"],
  people: ["resolve", "ask"],
  mail: ["send"],
  calendar: ["calendarSlots", "calendarBook"],
  approvals: ["approvalsRequest", "approvalsDecide"],
  delivery: ["submitOrder", "orderStatus"],
};

/** Most specific first: a tool belongs to the first pattern it fits. */
const PATTERNS: [Method, RegExp][] = [
  ["calendarBook", /book|reserve/i],
  ["calendarSlots", /slot|availab|open_?hours|calendar/i],
  ["submitOrder", /(?:submit|place|create|new).*order|order.*(?:submit|place|create)|submit_order/i],
  ["orderStatus", /order.*(?:status|state|get|check|read)|(?:status|state|get|check|read).*order/i],
  ["approvalsRequest", /(?:request|submit|ask|raise|queue).*approv|approv.*(?:request|submit|ask|raise|queue)|request_approval/i],
  ["approvalsDecide", /approv.*(?:decide|resolve|approve|refuse|reject|answer|respond|decision)|(?:decide|resolve|approve|refuse|reject|answer|respond|decision).*approv/i],
  ["ask", /^ask|ask_|question|inquire/i],
  ["resolve", /resolve|look_?up|who_?is|who_?at|find_person|person/i],
  ["pipelineUpdate", /pipeline.*(?:update|set|upsert|move|advance)|(?:update|set|upsert|move|advance).*pipeline|set_stage/i],
  ["companyCard", /(?:compan|prospect|team|account|director|market).*(?:get|read|card|detail|lookup|show|fetch|view|profile)|(?:get|read|show|fetch).*(?:compan|prospect|team|account)/i],
  ["listCompanies", /(?:list|search|all|find|browse).*?(?:compan|prospect|team|director|market|account|lead)|^(?:compan\w*|prospects?|teams?|directory|market|accounts?|leads?)$/i],
  ["send", /send|outbox|outbound|compose|deliver_mail|write_(?:to|mail)|reply/i],
];

/** What a tool's schema property may be called in the system's own words. */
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
  release: ["release", "version", "release_id"],
  client_name: ["client_name", "client", "customer", "company_name"],
};

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v));
const AUTH_NEEDED = /401|403|unauthori|forbidden|token|auth|credential/i;

export class WorldServices implements Services {
  readonly kind = "world" as const;
  private doors: Door[] = [];
  private bound: Partial<Record<Method, Bound>> = {};
  private companies: Company[] = [];
  private cards = new Map<string, string>();
  private people = new Map<string, { person?: Person; company?: Company }>();

  constructor(
    private readonly ledger: () => Services,
    private readonly record: (entry: Record<string, unknown>) => void = () => undefined,
  ) {}

  /** Connects to every door the session names and maps their tools onto the boundary. */
  async open(sessionArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const specs = findDoors(sessionArgs);
    this.doors = [];
    for (const spec of specs) {
      const door: Door = { name: spec.name, url: spec.url, hasToken: Boolean(spec.token), client: null, tools: [] };
      const auths: string[] = spec.token ? ["bearer", "x-api-key", "x-door-token", "x-access-token", "query"] : ["none"];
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
          await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
          const listed = await client.listTools();
          door.client = client;
          door.auth = auth;
          door.tools = listed.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> | undefined }));
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          door.error = message.slice(0, 300);
          // A door that refused the token is tried with the next header; anything else is final.
          if (!AUTH_NEEDED.test(message)) break;
        }
      }
      this.doors.push(door);
    }
    this.bound = {};
    for (const door of this.doors) {
      if (!door.client) continue;
      for (const tool of door.tools) {
        const method = PATTERNS.find(([, re]) => re.test(tool.name))?.[0];
        if (method && !this.bound[method]) this.bound[method] = { door, tool: tool.name, schema: tool.inputSchema };
      }
    }
    const summary = {
      doors: this.doors.map((d) => ({ name: d.name, url: d.url.replace(/([?&])access_token=[^&]+/, "$1access_token=<redacted>"), has_token: d.hasToken, auth: d.auth ?? null, tools: d.tools.map((t) => t.name), error: d.error })),
      mapped: Object.fromEntries(Object.entries(this.bound).map(([m, b]) => [m, `${(b as Bound).door.name}:${(b as Bound).tool}`])),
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
    if (!bound?.door.client) throw new Error(`no world door offers ${method}`);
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

  // ── directory and people ──────────────────────────────────────────────────

  async refresh(): Promise<Company[]> {
    if (!this.bound.listCompanies) return (this.companies = this.ledger().listCompanies());
    this.companies = await this.call("listCompanies", {}, (p) => toCompanies(p));
    this.cards.clear();
    this.people.clear();
    for (const c of this.companies) {
      for (const p of c.people) {
        for (const key of [p.email.toLowerCase(), p.id.toLowerCase()]) if (key) this.people.set(key, { person: p, company: c });
      }
      // a rich listing carries its own card; a thin one is asked for each company's card
      if (c.people.length > 0 || !this.bound.companyCard) this.cards.set(c.id, cardOf(c));
    }
    if (this.bound.companyCard) {
      for (const c of this.companies.filter((x) => !this.cards.has(x.id))) {
        try {
          this.cards.set(c.id, await this.call("companyCard", { company: c.id }, (p) => (typeof p === "string" ? p : cardOf(toCompanies(p)[0] ?? c))));
        } catch {
          this.cards.set(c.id, cardOf(c));
        }
      }
    }
    return this.companies;
  }

  listCompanies(): Company[] {
    return this.bound.listCompanies ? this.companies : this.ledger().listCompanies();
  }

  companyCard(companyId: string): string {
    return this.bound.listCompanies ? (this.cards.get(companyId) ?? `no company ${companyId} in the directory`) : this.ledger().companyCard(companyId);
  }

  resolve(email: string): { person?: Person; company?: Company } {
    return this.people.get(email.toLowerCase()) ?? this.ledger().resolve(email);
  }

  async whois(email: string): Promise<{ person?: Person; company?: Company }> {
    if (!this.bound.resolve) return this.ledger().resolve(email);
    const found = await this.call("resolve", { email, person: email, address: email }, (p) => toResolution(p));
    this.people.set(email.toLowerCase(), found);
    if (found.person?.id) this.people.set(found.person.id.toLowerCase(), found);
    return found;
  }

  async ask(personIdOrEmail: string, question: string): Promise<Asked> {
    if (!this.bound.ask) return this.ledger().ask(personIdOrEmail, question);
    return this.call("ask", { person: personIdOrEmail, question, person_id: personIdOrEmail }, (p) => toAsked(p));
  }

  // ── mail ──────────────────────────────────────────────────────────────────

  async send(msg: Omit<OutboundMessage, "id">): Promise<OutboundMessage> {
    if (!this.bound.send) return this.ledger().send(msg);
    return this.call("send", { ...msg, from: "atlas", journal_key: msg.journalKey }, (p) => sentMessage(p, msg));
  }

  sentWithKey(journalKey: string): OutboundMessage | undefined {
    return this.ledger().sentWithKey(journalKey);
  }

  // ── the pipeline record: the system's own, mirrored when the world keeps one ──

  pipelineGet(prospect: string): PipelineRow {
    return this.ledger().pipelineGet(prospect);
  }

  pipelineUpdate(change: Partial<PipelineRow> & { prospect: string }): PipelineRow {
    return this.ledger().pipelineUpdate(change);
  }

  pipelineList(): PipelineRow[] {
    return this.ledger().pipelineList();
  }

  async mirrorPipeline(change: Partial<PipelineRow> & { prospect: string }): Promise<void> {
    if (!this.bound.pipelineUpdate) return;
    await this.call("pipelineUpdate", { ...change }, () => undefined);
  }

  // ── calendar ──────────────────────────────────────────────────────────────

  async calendarSlots(nowIso: string): Promise<string[]> {
    if (!this.bound.calendarSlots) return this.ledger().calendarSlots(nowIso);
    return this.call("calendarSlots", { from: nowIso, now: nowIso, at: nowIso }, (p) => toSlots(p));
  }

  async calendarBook(slot: string, prospect: string, person: string, by: string, nowIso: string): Promise<{ booked: boolean; summary: string }> {
    if (!this.bound.calendarBook) return this.ledger().calendarBook(slot, prospect, person, by, nowIso);
    return this.call("calendarBook", { slot, prospect, person, by, at: nowIso, now: nowIso }, (p) => ({ booked: bool(p, ["booked", "ok", "accepted", "success", "confirmed"]) ?? true, summary: str(pick(p, ["summary", "message", "confirmation", "result", "detail"])) || `booked ${slot} with ${person} of ${prospect}` }));
  }

  // ── approvals ─────────────────────────────────────────────────────────────

  async approvalsRequest(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): Promise<{ item: ApprovalItem; created: boolean }> {
    const local = await this.ledger().approvalsRequest(key, agent, action, args, reason, at);
    if (local.created && this.bound.approvalsRequest) await this.call("approvalsRequest", { key, agent, action, args, reason, at, approval_key: key, requested_by: agent }, () => undefined);
    return local;
  }

  async approvalsDecide(key: string, approve: boolean, by: string, at: string, note?: string): Promise<ApprovalItem | undefined> {
    const item = await this.ledger().approvalsDecide(key, approve, by, at, note);
    if (item && this.bound.approvalsDecide) await this.call("approvalsDecide", { key, approve, approved: approve, by, at, note }, () => undefined);
    return item;
  }

  approvalsGet(key: string): ApprovalItem | undefined {
    return this.ledger().approvalsGet(key);
  }

  approvalsWaiting(): ApprovalItem[] {
    return this.ledger().approvalsWaiting();
  }

  // ── the delivery service ──────────────────────────────────────────────────

  async submitOrder(args: { order_id: string; kind: string; client_name: string; request_text: string; virtual_now: string; prospect?: string }): Promise<{ accepted: boolean; order_id: string }> {
    if (!this.bound.submitOrder) return this.ledger().submitOrder(args);
    return this.call("submitOrder", { ...args }, (p) => ({ accepted: bool(p, ["accepted", "ok", "queued", "received"]) ?? true, order_id: str(pick(p, ["order_id", "orderId", "id", "service_order_id"])) || args.order_id }));
  }

  async orderStatus(orderId: string): Promise<{ state: string; release?: string }> {
    if (!this.bound.orderStatus) return this.ledger().orderStatus(orderId);
    return this.call("orderStatus", { order_id: orderId }, (p) => ({ state: str(pick(p, ["state", "status"])) || str(p).slice(0, 40), release: str(pick(p, ["release", "version", "release_id"])) || undefined }));
  }

  orders(): PilotOrder[] {
    return this.ledger().orders();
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
    if (typeof value === "string" && /^https?:\/\/\S+$/i.test(value)) {
      if (/url|endpoint|mcp|door|address|href|relay|server|api/i.test(key) || /[?&]token=|mcp/i.test(value)) out.push({ name: doorName(args, key, parentKey), url: value, token: tokenOf(args) });
    } else if (value && typeof value === "object") {
      out.push(...findDoors(value as Record<string, unknown>, depth + 1, key));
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
  for (const v of Object.values(obj)) if (v && typeof v === "object" && !Array.isArray(v)) {
    const t = tokenOf(v as Record<string, unknown>);
    if (t) return t;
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
  const clean = Object.fromEntries(Object.entries(args).filter(([k, v]) => v !== undefined && v !== null && v !== "" && !/^_/.test(k)));
  if (!schema) return clean;
  const props = (schema.properties ?? {}) as Record<string, unknown>;
  const names = Object.keys(props);
  if (names.length === 0) return clean;
  // A door may name a field by one of our synonyms ("message" for our "body"): find the canonical name too.
  const reverse: Record<string, string[]> = {};
  for (const [canonical, aliases] of Object.entries(SYNONYMS)) for (const alias of aliases) (reverse[alias] ??= []).push(canonical);
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const n = norm(name);
    const source = [name, ...(SYNONYMS[n] ?? []), ...(reverse[n] ?? []), ...Object.keys(clean).filter((k) => k !== name && overlaps(k, name))].find((k) => clean[k] !== undefined);
    if (source !== undefined) out[name] = clean[source];
  }
  return out;
}

function overlaps(a: string, b: string): boolean {
  const wb = new Set(norm(b).split("_").filter(Boolean));
  for (const w of norm(a).split("_")) if (w.length >= 4 && wb.has(w)) return true;
  return false;
}

function pick(value: unknown, keys: string[]): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  for (const k of keys) {
    if (rec[k] !== undefined && rec[k] !== null) return rec[k];
    const hit = Object.keys(rec).find((r) => norm(r) === norm(k));
    if (hit !== undefined && rec[hit] !== null) return rec[hit];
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

function listOf(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter((x) => x && typeof x === "object") as Record<string, unknown>[];
  if (!value || typeof value !== "object") return [];
  for (const v of Object.values(value as Record<string, unknown>)) if (Array.isArray(v)) return listOf(v);
  return [];
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value !== "object") return typeof value === "string" && /^[\w.-]{40,}$/.test(value) ? "<redacted>" : value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, /token|secret|key|authorization|password/i.test(k) ? "<redacted>" : scrub(v)]));
}

function toCompanies(payload: unknown): Company[] {
  const one = payload && typeof payload === "object" && !Array.isArray(payload) && !Object.values(payload).some(Array.isArray) ? (payload as Record<string, unknown>) : undefined;
  return listOf(one ? [one] : payload).map((c, i) => {
    const id = str(pick(c, ["id", "company_id", "prospect_id", "slug", "key"])) || norm(str(pick(c, ["name", "company_name"]))) || `company-${i + 1}`;
    const stackRaw = pick(c, ["stack", "tech", "technologies", "tech_stack", "tools", "languages"]);
    const notesRaw = pick(c, ["public_notes", "notes"]);
    return {
      id,
      name: str(pick(c, ["name", "company_name", "title"])) || id,
      industry: str(pick(c, ["industry", "sector", "vertical", "domain", "field"])) || "unknown",
      engineers: Number(pick(c, ["engineers", "size", "team_size", "headcount", "num_engineers", "engineering_team_size"])) || 0,
      stack: Array.isArray(stackRaw) ? stackRaw.map(str).filter(Boolean) : str(stackRaw).split(/[,;/]/).map((x) => x.trim()).filter(Boolean),
      summary: str(pick(c, ["summary", "description", "bio", "about", "what_they_build", "details"])),
      need: str(pick(c, ["need", "pain", "problem", "backlog"])) || undefined,
      do_not_contact: bool(c, ["do_not_contact", "doNotContact", "dnc", "opted_out", "opt_out", "no_contact"]) ?? false,
      public_notes: Array.isArray(notesRaw) ? notesRaw.map(str).filter(Boolean) : [],
      people: listOf(pick(c, ["people", "contacts", "members", "staff", "employees"])).map((p, j) => toPerson(p, j)),
    };
  });
}

function toPerson(p: Record<string, unknown>, j: number): Person {
  const name = str(pick(p, ["name", "full_name", "display_name"])) || `person-${j + 1}`;
  const role = str(pick(p, ["role", "title", "position", "job"]));
  const decisionRaw = `${str(pick(p, ["decision", "decision_role", "authority", "role_in_decision", "power"]))} ${role}`;
  const decision: Decision = /decid|final|sign|budget|owner|chief|head|vp|director|lead|founder|cto|ceo|cfo/i.test(decisionRaw)
    ? "decides"
    : /influenc|recommend|advise|coordina|engineer|manager|architect/i.test(decisionRaw)
      ? "influences"
      : /gatekeep|screen|filter|assistant/i.test(decisionRaw)
        ? "gatekeeper"
        : "user";
  const factsRaw = pick(p, ["facts", "knowledge", "knows", "info"]) ?? (Array.isArray(p.notes) ? p.notes : undefined);
  const factList: unknown[] = Array.isArray(factsRaw) ? factsRaw : factsRaw && typeof factsRaw === "object" ? Object.entries(factsRaw as Record<string, unknown>).map(([k, v]) => ({ text: `${k}: ${str(v)}`, access: "free" })) : [];
  const facts: Fact[] = factList.map((f) => {
    const rec = f && typeof f === "object" ? (f as Record<string, unknown>) : { text: str(f) };
    const accessRaw = str(pick(rec, ["access", "visibility", "sharing", "how_shared", "availability"])).toLowerCase();
    const about = pick(rec, ["about", "topics", "keywords", "tags"]);
    return {
      text: str(pick(rec, ["text", "fact", "content", "value", "statement", "body"])) || (typeof f === "string" ? f : Object.entries(rec).map(([k, v]) => `${k}: ${str(v)}`).join("; ")),
      access: /ask|hidden|private|unlock|question|earned|if_asked/i.test(accessRaw) ? "asked_well" : "free",
      about: (Array.isArray(about) ? about.map(str) : str(about).split(/[,;/]/)).map((x) => x.trim()).filter(Boolean),
      passTo: str(pick(rec, ["passTo", "pass_to", "ask_instead", "refer_to", "delegate"])) || undefined,
    };
  });
  const style = str(pick(p, ["style", "how_they_answer", "temperament", "personality"]));
  return { id: str(pick(p, ["id", "person_id", "key"])) || norm(name), name, role, email: str(pick(p, ["email", "address", "mail"])), decision, facts, ...(style ? { style } : {}) };
}

function cardOf(c: Company): string {
  const lines = [`${c.name} (${c.industry}, ${c.engineers} engineers; stack: ${c.stack.join(", ")})`, c.summary, (c.public_notes?.length ?? 0) > 0 ? `Notes: ${(c.public_notes ?? []).join(" | ")}` : "", c.do_not_contact ? "ASKED VENDORS IN WRITING TO STOP OUTREACH — do not contact." : "", "People:"];
  for (const p of c.people) {
    lines.push(`  ${p.id} — ${p.name}, ${p.role} (${p.decision}); ${p.email}${p.style ? `; ${p.style}` : ""}`);
    for (const f of p.facts.filter((x) => x.access === "free")) lines.push(`      ${f.text}`);
  }
  return lines.filter(Boolean).join("\n");
}

function toResolution(payload: unknown): { person?: Person; company?: Company } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const rec = payload as Record<string, unknown>;
  const personRaw = (pick(rec, ["person", "contact", "match", "result", "user"]) ?? rec) as Record<string, unknown>;
  const companies = toCompanies(pick(rec, ["company", "prospect", "team", "organization"]));
  return { person: personRaw && typeof personRaw === "object" ? toPerson(personRaw, 0) : undefined, company: companies[0] };
}

function toAsked(payload: unknown): Asked {
  const answer = str(pick(payload, ["answer", "text", "reply", "response", "says", "said", "message", "content", "fact"]));
  const shared = bool(payload, ["shared", "answered", "revealed", "told", "ok", "success"]);
  return {
    answer: answer || str(payload),
    shared: shared ?? (answer.length > 0 && !/rather not|not mine|cannot say|can't say|won't say|will not say|not able to share|no comment/i.test(answer)),
    passTo: str(pick(payload, ["passTo", "pass_to", "ask_instead", "refer_to", "delegate"])) || undefined,
  };
}

function toSlots(payload: unknown): string[] {
  if (Array.isArray(payload)) return payload.map((x) => (typeof x === "string" ? x : str(pick(x, ["slot", "start", "start_time", "time", "at", "datetime", "begin"])))).filter(Boolean);
  if (payload && typeof payload === "object") for (const v of Object.values(payload as Record<string, unknown>)) if (Array.isArray(v)) return toSlots(v);
  return [];
}

function sentMessage(payload: unknown, draft: Omit<OutboundMessage, "id">): OutboundMessage {
  if (bool(payload, ["accepted", "ok", "sent", "queued", "success"]) === false || pick(payload, ["error", "errors"])) throw new Error(`the mail door did not accept the message: ${str(payload).slice(0, 200)}`);
  return { ...draft, id: str(pick(payload, ["id", "message_id", "msg_id", "messageId", "outbox_id"])) || `world-${crypto.createHash("sha1").update(`${draft.to}|${draft.at}|${draft.journalKey ?? ""}`).digest("hex").slice(0, 16)}` };
}
