import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { debug, problem } from "./debug-log.js";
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
  /** the same tool behind another token of the same world, tried when this one is not allowed to call it */
  alternates: Door[];
}

export type Method = "listCompanies" | "companyCard" | "listPeople" | "resolve" | "ask" | "send" | "reply" | "pipelineUpdate" | "calendarSlots" | "calendarBook" | "approvalsRequest" | "approvalState" | "submitOrder" | "orderStatus";

/** What each capability cannot do without; the other methods make it better where a door has them. */
const CAPABILITY: Record<string, Method[]> = {
  directory: ["listCompanies"],
  people: ["ask"],
  mail: ["send"],
  calendar: ["calendarSlots", "calendarBook"],
  // Asking is the agent's half. Deciding is the owner's: a tool that decides is never bound (rule R10).
  approvals: ["approvalsRequest"],
  delivery: ["submitOrder", "orderStatus"],
};

/** Without these there is no week: no one to write to, no way to write, no call, no order. */
const ESSENTIAL: Method[] = ["listCompanies", "companyCard", "send", "calendarBook", "approvalsRequest", "submitOrder"];

const COMPANY = /^(compan(y|ies)|accounts?|prospects?|teams?|leads?|orgs?|organi[sz]ations?|customers?|clients?|director(y|ies)|market)$/;
const PERSON = /^(persons?|people|personas?|contacts?|staff|members?)$/;
const MAIL = /^(e?mails?|messages?|outbox|inbox|mailbox|threads?)$/;
const CALENDAR = /^(calendars?|slots?|agenda|availability|openings?|schedule|meetings?|calls?|appointments?|events?)$/;
const ORDER = /^(orders?|pilots?|deliver(y|ies)|fulfil?ment)$/;
const APPROVAL = /^(approvals?|approve|permissions?|signoffs?|authori[sz]ations?)$/;
const LIST = /^(list|search|find|browse|all|index|query|enumerate)$/;
const GET = /^(get|read|show|fetch|view|card|details?|profile|lookup|open|describe)$/;

/**
 * What a tool is for, read from the words of its name whichever way round they come
 * ("list_companies", "directory_list", "crm.searchAccounts") and from the fields it takes.
 * Returns how well it fits a method; 0 means it does not.
 */
const FIT: Record<Method, (t: { words: string[]; has: (re: RegExp) => boolean; props: string[]; required: string[] }) => number> = {
  approvalsRequest: ({ has }) => ((has(APPROVAL) || has(/^owner$/)) && has(/^(request|submit|ask|raise|queue|propose|create|new|seek)$/) && !has(/^(decide|list|get|check)$/) ? (has(APPROVAL) ? 9 : 7) : 0),
  approvalState: ({ has }) => (has(APPROVAL) && (has(GET) || has(LIST) || has(/^(status|state|check|poll|result|outcome|decision)$/)) && !has(/^(request|submit|decide)$/) ? 8 : 0),
  submitOrder: ({ has }) => (has(ORDER) && has(/^(submit|place|create|new|start)$/) && !has(APPROVAL) ? 9 : 0),
  orderStatus: ({ has }) => (has(ORDER) && (has(/^(status|state|stage|progress|check|track|poll)$/) || has(GET)) && !has(/^(submit|place|create|update|set|cancel)$/) && !has(APPROVAL) ? 8 : 0),
  calendarBook: ({ has, words }) => (has(CALENDAR) && has(/^(book|reserve|create|add|arrange|hold|confirm|set|propose|make)$/) ? 9 : words.includes("schedule") && has(/^(call|meeting|appointment|event)$/) ? 9 : has(/^(book|reserve)$/) ? 6 : 0),
  calendarSlots: ({ has }) => (has(/^(slots?|openings?|availability|available|free)$/) && !has(/^(book|reserve|create|update|cancel|delete)$/) ? 8 : has(/^(calendar|agenda)$/) && (has(LIST) || has(GET)) && !has(/^(book|create|cancel|delete|update)$/) ? 5 : 0),
  ask: ({ has, props }) => (has(/^(ask|question|interview|inquire)$/) && !has(APPROVAL) && !has(/^owner$/) ? (props.some((p) => /question|query|^q$|text|message/.test(p)) || props.length === 0 ? 9 : 3) : 0),
  reply: ({ has, props }) => (has(/^(reply|respond|answer)$/) && !has(APPROVAL) && !has(LIST) && !has(GET) ? (props.some((p) => /message|thread|reply_to|conversation/.test(p)) || props.length === 0 ? 8 : 2) : 0),
  send: ({ has, props }) => {
    if (has(/^(reply|respond|draft|cancel|delete|get|list|read|search)$/)) return 0;
    const body = props.some((p) => /body|text|content|message|html/.test(p));
    return has(/^(send|compose|write|post|deliver)$/) ? (has(MAIL) ? 9 : 0) + (body || props.length === 0 ? 1 : 0) : 0;
  },
  listPeople: ({ has }) => (has(PERSON) && has(LIST) ? 7 : 0),
  resolve: ({ has, required }) => (has(/^(resolve|whois|who)$/) ? 8 : has(PERSON) && (has(GET) || has(/^(lookup|find)$/)) ? (required.length <= 1 ? 6 : 3) : 0),
  companyCard: ({ has, props }) => (has(COMPANY) && has(GET) && !has(PERSON) && props.length > 0 ? 8 : 0),
  listCompanies: ({ has, words, required }) => (has(PERSON) || has(/^(update|set|create|delete)$/) ? 0 : has(COMPANY) && has(LIST) ? 9 : words.length === 1 && has(COMPANY) ? 7 : has(COMPANY) && has(GET) && required.length === 0 ? 5 : 0),
  pipelineUpdate: ({ has }) => ((has(/^(pipeline|stage|deal|opportunity|crm)$/) || has(COMPANY)) && has(/^(update|set|upsert|move|advance|log)$/) ? (has(/^(pipeline|stage|deal)$/) ? 8 : 4) : 0),
};

const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * What a schema's field may be called, by our own name for the value. The values a
 * method passes are looked up under every name of their row, best match first.
 */
const SYNONYMS: Record<string, string[]> = {
  to: ["to", "recipient", "recipients", "to_email", "email", "address", "to_address", "receiver", "dest", "destination"],
  from: ["from", "sender", "sender_address", "from_address"],
  person: ["person", "person_id", "persona", "persona_id", "contact", "contact_id", "contact_person", "recipient_id", "attendee", "attendee_id", "participant", "invitee", "with", "to_id", "member_id", "user_id"],
  prospect: ["prospect", "prospect_id", "company", "company_id", "team", "team_id", "account", "account_id", "client", "client_id", "org_id", "organization_id", "customer_id", "lead_id", "deal_id", "account_ref", "company_ref"],
  subject: ["subject", "title", "topic", "subject_line", "headline"],
  body: ["body", "text", "content", "message", "body_text", "body_html", "plain_text", "message_text", "html"],
  question: ["question", "query", "q", "text", "message", "prompt"],
  company: ["company", "company_id", "prospect", "prospect_id", "team", "team_id", "account", "account_id", "account_ref", "id", "name", "ref", "slug"],
  order_id: ["order_id", "order_ref", "order", "client_order_id", "id", "reference", "product_id"],
  approval_id: ["approval_id", "signoff_id", "decision_id", "ticket", "ticket_id", "request_id", "id", "key", "approval", "ref"],
  message_id: ["message_id", "email_id", "mail_id", "in_reply_to", "reply_to", "reply_to_message_id", "thread_id", "conversation_id", "msg_id"],
  kind: ["kind", "type", "order_kind", "category"],
  request_text: ["request_text", "request", "text", "spec", "instructions", "description"],
  virtual_now: ["virtual_now", "now", "current_time", "submitted_at", "at", "timestamp", "time", "after", "since", "from", "start", "from_date"],
  slot: ["slot", "start", "start_time", "starts_at", "start_at", "time", "when", "at", "datetime", "begin", "scheduled_for"],
  slot_id: ["slot_id", "opening_id", "availability_id", "slot_ref", "event_id"],
  slot_end: ["end", "end_time", "ends_at", "end_at"],
  idempotency_key: ["idempotency_key", "request_id", "client_request_id", "client_token", "client_key", "dedupe_key", "idempotency_token", "client_ref", "external_id", "nonce", "request_key"],
  key: ["key", "approval_key", "id", "request_id", "ref", "reference"],
  approve: ["approve", "approved", "decision", "accept", "granted"],
  note: ["note", "notes", "reason", "comment", "message", "agenda", "description", "summary"],
  by: ["by", "decided_by", "owner", "actor", "user", "booked_by"],
  action: ["action", "tool", "operation", "kind", "type", "what", "topic", "title", "subject", "request"],
  args: ["args", "arguments", "params", "payload", "details", "context", "data"],
  reason: ["reason", "why", "note", "justification", "rationale", "details", "description", "message", "text", "summary", "body"],
  agent: ["agent", "agent_id", "requested_by", "by", "requester"],
  release: ["release", "version", "release_id"],
  client_name: ["client_name", "client", "customer", "company_name", "customer_name"],
  stage: ["stage", "status", "state"],
};

/** One spelling for a name: "companyId", "Company ID" and "company-id" are all company_id. */
const norm = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v));
const AUTH_NEEDED = /401|403|unauthori|forbidden|token|auth|credential/i;
const NOT_ALLOWED = /forbidden|not allowed|not permitted|permission|unauthori|403|401/i;
/** An error that says "not now" rather than "not like this". */
export const TRANSIENT_DOOR = /\b(429|500|502|503|504)\b|unavailable|overloaded|try (again|later)|too many requests|rate.?limit|timed?.?out|fetch failed|econn|socket|network|brownout|is down/i;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface WorldOptions {
  /** asked once per session about a door no rule could read: which tool does this, which field takes that. Answers with one JSON object. */
  adviser?: (question: string) => Promise<Record<string, unknown> | null>;
  /** real time between the tries of a call a door could not take (ms); the simulator runs its clock faster */
  retryMs?: number[];
  /** where what was learnt about the doors is kept, so that a restart reads them as before; it holds names only, no token */
  learnt?: { read(): Learnt | undefined; write(l: Learnt): void };
}

/** What the adviser told about a set of doors: which tool does what, which field takes what, what a record calls things. */
export interface Learnt {
  /** the tools and their fields it was told of */
  doors: string;
  tools: Partial<Record<Method, string>>;
  fields: Partial<Record<Method, Record<string, string>>>;
  record: Record<string, string>;
}

export class WorldServices implements Services {
  readonly kind = "world" as const;
  private doors: Door[] = [];
  private bound: Partial<Record<Method, Bound>> = {};
  private companies: Company[] = [];
  private cards = new Map<string, string>();
  /** each company's line in the listing, as last read */
  private lines = new Map<string, string>();
  private people = new Map<string, { person?: Person; company?: Company }>();
  /** what a door calls its slots, by their start */
  private slotIds = new Map<string, { id?: string; end?: string }>();
  /** for each tool, a field it asks for under a name of its own → our name for the value (the adviser's answer) */
  private fieldNames: Partial<Record<Method, Record<string, string>>> = {};
  /** what the directory's records call the things we look for → our word for them (the adviser's answer) */
  private recordNames: Record<string, string> = {};
  /** one line of the listing as the door gave it, and whether a company's card has been looked at for its words */
  private firstLine: Rec | undefined;
  private cardLearnt = false;
  /** a question about the doors got no answer (the model was out): it is asked again at the next look at the directory */
  private stillToAsk = false;
  /** how often the doors may still be asked about again when an answer left a needed field empty */
  private asksLeft = 6;
  /** the id each message came back with, by the key it was sent under */
  private sentIds = new Map<string, string>();
  private mirrorFailures = 0;

  constructor(
    private readonly ledger: () => Services,
    private readonly keep: (entry: Record<string, unknown>) => void = () => undefined,
    private readonly opts: WorldOptions = {},
  ) {}

  /** What passed through a door goes on the world's record and, beside the event it was for, in the debug log. */
  private record(entry: Record<string, unknown>): void {
    this.keep(entry);
    const { at: _at, ...rest } = entry;
    if (entry.isError) problem("market_call_failed", typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result ?? ""), rest);
    else debug("market_call", rest);
  }

  /** Connects to every door the session names and maps their tools onto the boundary. */
  async open(sessionArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const specs = findDoors(sessionArgs);
    this.doors = await Promise.all(specs.map((spec) => this.connect(spec)));
    this.bound = {};
    this.fieldNames = {};
    this.recordNames = {};
    this.firstLine = undefined;
    this.cardLearnt = false;
    this.mirrorFailures = 0;
    this.bindByName();
    this.asksLeft = 6;
    this.recall();
    const unfilled = await this.readDoors();
    const summary = {
      doors: this.doors.map((d) => ({ name: d.name, url: d.url.replace(/([?&])access_token=[^&]+/, "$1access_token=<redacted>"), has_token: d.hasToken, auth: d.auth ?? null, tools: d.tools.map((t) => t.name), error: d.error })),
      mapped: Object.fromEntries(Object.entries(this.bound).map(([m, b]) => [m, `${(b as Bound).door.name}:${(b as Bound).tool}`])),
      offers: this.offers(),
      ...(Object.keys(unfilled).length > 0 ? { fields_without_a_value: unfilled } : {}),
    };
    this.record({ at: new Date().toISOString(), method: "open", ...summary });
    return summary;
  }

  /** What the names of the tools and fields did not give away is asked; returns the fields nothing of ours fits. */
  private async readDoors(): Promise<Record<string, string[]>> {
    this.stillToAsk = false;
    await this.bindByAdvice();
    const unfilled = await this.checkFields();
    // A helper whose fields cannot all be filled would only be refused each time: the work goes on without it.
    // One the work cannot do without is asked about again at the next look: an answer is not the same each time.
    if (!this.stillToAsk && this.opts.adviser && ESSENTIAL.some((m) => unfilled[m]) && this.asksLeft-- > 0) this.stillToAsk = true;
    else if (!this.stillToAsk) for (const m of ["pipelineUpdate", "reply", "listPeople", "resolve", "approvalState", "companyCard"] as Method[]) if (unfilled[m]) delete this.bound[m];
    this.remember();
    return unfilled;
  }

  /** The doors by their tools and fields: what was learnt holds for exactly these. */
  private signature(): string {
    return hashKey(JSON.stringify(this.doors.flatMap((d) => d.tools.map((t) => [t.name, Object.keys((t.inputSchema?.properties ?? {}) as object).sort()])).sort()));
  }

  private remember(): void {
    this.opts.learnt?.write({ doors: this.signature(), tools: Object.fromEntries(Object.entries(this.bound).map(([m, b]) => [m, (b as Bound).tool])), fields: this.fieldNames, record: this.recordNames });
  }

  private recall(): void {
    const l = this.opts.learnt?.read();
    if (!l || l.doors !== this.signature()) return;
    for (const [m, tool] of Object.entries(l.tools) as [Method, string][]) {
      const door = this.bound[m] || Object.values(this.bound).some((b) => (b as Bound).tool === tool) ? undefined : this.doors.find((d) => d.client && d.tools.some((t) => t.name === tool));
      if (door) this.bound[m] = { door, tool, schema: door.tools.find((t) => t.name === tool)!.inputSchema, alternates: [] };
    }
    this.fieldNames = l.fields;
    this.recordNames = l.record;
    this.cardLearnt = Object.keys(l.record).length > 0;
  }

  private unanswered(): null {
    this.stillToAsk = true;
    return null;
  }

  private async connect(spec: DoorSpec): Promise<Door> {
    const door: Door = { name: spec.name, url: spec.url, hasToken: Boolean(spec.token), client: null, tools: [] };
    const auths: string[] = spec.token ? ["bearer", "x-api-key", "x-door-token", "x-access-token", "query"] : ["none"];
    for (const auth of auths) {
      const headers: Record<string, string> = {};
      let url = spec.url;
      if (spec.token) {
        if (auth === "bearer") headers.authorization = `Bearer ${spec.token}`;
        else if (auth === "query") url = `${spec.url}${spec.url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(spec.token)}`;
        else headers[auth] = spec.token;
      }
      let refused = false;
      for (const wait of [0, ...this.retries()]) {
        if (wait > 0) await sleep(wait);
        try {
          const client = new Client({ name: "atlas-operator", version: "1.0.0" });
          await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
          for (let cursor: string | undefined, page = 0; page < 20; page++) {
            const listed = await client.listTools(cursor ? { cursor } : undefined);
            door.tools.push(...listed.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> | undefined })));
            cursor = listed.nextCursor;
            if (!cursor) break;
          }
          door.client = client;
          door.auth = auth;
          door.error = undefined;
          return door;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          door.error = message.slice(0, 300);
          problem("door_not_open", error, { door: door.name, sent_as: auth });
          door.tools = [];
          refused = AUTH_NEEDED.test(message);
          if (refused || !TRANSIENT_DOOR.test(message)) break;
        }
      }
      // A door that refused the token is tried with the next header; anything else is final.
      if (!refused) break;
    }
    return door;
  }

  private retries(): number[] {
    return this.opts.retryMs ?? [400, 1_200, 3_000];
  }

  /** Every tool to the method it fits best; a tool serves one method, a method takes one tool. */
  private bindByName(): void {
    const fits: { method: Method; score: number; door: Door; tool: Door["tools"][number] }[] = [];
    for (const door of this.doors.filter((d) => d.client)) {
      for (const tool of door.tools) {
        const words = wordsOf(tool.name);
        const props = Object.keys((tool.inputSchema?.properties ?? {}) as Record<string, unknown>).map(norm);
        const facts = { words, has: (re: RegExp) => words.some((w) => re.test(w)), props, required: requiredOf(tool.inputSchema) };
        for (const method of Object.keys(FIT) as Method[]) {
          const score = FIT[method](facts);
          if (score > 0) fits.push({ method, score, door, tool });
        }
      }
    }
    fits.sort((x, y) => y.score - x.score); // stable: between equals the first door listed wins
    const taken = new Set<string>();
    for (const f of fits) {
      const held = this.bound[f.method];
      if (held) {
        if (held.tool === f.tool.name && held.door !== f.door) held.alternates.push(f.door);
        continue;
      }
      if (taken.has(f.tool.name)) continue;
      taken.add(f.tool.name);
      this.bound[f.method] = { door: f.door, tool: f.tool.name, schema: f.tool.inputSchema, alternates: [] };
    }
  }

  /** What no name gave away is asked once: the adviser picks among the tools left over, and only a real, unused tool is taken. */
  private async bindByAdvice(): Promise<void> {
    const PURPOSE: Partial<Record<Method, string>> = {
      listCompanies: "list the companies of the market",
      companyCard: "read one company's details and people",
      ask: "ask a person a question",
      send: "send a message to a person",
      calendarSlots: "list open times for a call",
      calendarBook: "book a call in an open time",
      approvalsRequest: "ask the owner to approve something (never: decide an approval)",
      approvalState: "read whether the owner has decided a request (never: decide it)",
      submitOrder: "place an order with the delivery service",
      orderStatus: "read an order's state",
    };
    const used = new Set(Object.values(this.bound).map((b) => (b as Bound).tool));
    const left = this.doors.filter((d) => d.client).flatMap((d) => d.tools.filter((t) => !used.has(t.name)).map((t) => ({ d, t })));
    const missing = (Object.keys(PURPOSE) as Method[]).filter((m) => !this.bound[m]);
    if (!this.opts.adviser || left.length === 0 || missing.length === 0) return;
    const answer = await this.opts
      .adviser(
        [
          "Tools offered by a simulated market, and jobs that still need a tool. For each job name the ONE tool that does it, or null when none does. Never choose a tool that decides, approves, deletes or cancels.",
          `Jobs: ${JSON.stringify(Object.fromEntries(missing.map((m) => [m, PURPOSE[m]])))}`,
          `Tools: ${JSON.stringify(left.map(({ t }) => ({ name: t.name, description: (t.description ?? "").slice(0, 200), fields: Object.keys((t.inputSchema?.properties ?? {}) as object) })))}`,
          'Reply with ONE JSON object: {"<job>": "<tool name or null>"}',
        ].join("\n"),
      )
      .catch((error: unknown) => {
        problem("doors_not_read", error, { still_without_a_tool: missing });
        return this.unanswered();
      });
    for (const m of missing) {
      const hit = left.find(({ t }) => t.name === answer?.[m] && !used.has(t.name));
      if (!hit || /approve|decide|delete|cancel|reject/i.test(hit.t.name.replace(/approvals?/gi, ""))) continue;
      used.add(hit.t.name);
      this.bound[m] = { door: hit.d, tool: hit.t.name, schema: hit.t.inputSchema, alternates: [] };
    }
  }

  /**
   * Every field a bound tool requires must have a value of ours behind it. The ones no word list knows are asked about
   * once, tool by tool. An answer counts only when it names a value we hold for that tool, and a value fills one field:
   * a message's key filled with a company's id would make every later message to that company a repeat of the first.
   */
  private async checkFields(): Promise<Record<string, string[]>> {
    const bound = Object.entries(this.bound) as [Method, Bound][];
    const lacking = (m: Method, b: Bound): string[] => {
      const got = projectArgs(b.schema, SAMPLE[m], this.fieldNames[m]);
      return rawRequired(b.schema).filter((r) => got[r] === undefined);
    };
    const unsure = bound.map(([m, b]) => ({ m, b, fields: rawRequired(b.schema).filter((r) => !fieldIsKnown(r, SAMPLE[m]) && this.fieldNames[m]?.[norm(r)] === undefined) })).filter((x) => x.fields.length > 0);
    // What the first answer left open is asked for once more; the same field at another tool of the market settles it too.
    // What is open after that would have the call refused every time: the last round asks for the likeliest of the values not yet used.
    const used = (m: Method, b: Bound): Set<string> => new Set([...valuesTaken(b.schema, SAMPLE[m]), ...Object.values(this.fieldNames[m] ?? {})]);
    for (let round = 0; round < 3 && this.opts.adviser; round++) {
      const last = round === 2;
      const open = round === 0 ? unsure : unsure.map(({ m, b, fields }) => ({ m, b, fields: fields.filter((f) => lacking(m, b).includes(f)) })).filter((x) => x.fields.length > 0);
      if (open.length === 0) break;
      const answer = await this.opts
        .adviser(
          [
            last
              ? "Tools that refuse a call without the listed fields, and the values we hold that are not used yet. For each field name the ONE value it most likely means, even when the name fits loosely; null only when none of them could be meant."
              : "Tools that require fields under names of their own, and the values we hold for each tool. For each listed field name the ONE value that belongs in it, or null when none does. Within a tool no value is used twice.",
            JSON.stringify(
              open.map(({ m, b, fields }) => {
                const tool = b.door.tools.find((t) => t.name === b.tool);
                return { tool: b.tool, description: (tool?.description ?? "").slice(0, 200), fields: Object.fromEntries(fields.map((f) => [f, (b.schema?.properties as Record<string, unknown>)?.[f] ?? {}])), values: Object.fromEntries(Object.keys(SAMPLE[m]).filter((v) => !last || !used(m, b).has(v)).map((v) => [v, MEANING[v] ?? v])) };
              }),
            ),
            'Reply with ONE JSON object: {"<tool>": {"<field>": "<value name or null>"}}',
          ].join("\n"),
        )
        .catch(() => this.unanswered());
      for (const { m, b, fields } of open) {
        const taken = valuesTaken(b.schema, SAMPLE[m]);
        const own = answer?.[b.tool];
        const said = (isRec(own) ? own : answer) ?? {};
        const names = (this.fieldNames[m] ??= {});
        for (const f of fields) {
          const value = said[f];
          if (typeof value !== "string" || !(value in SAMPLE[m]) || taken.has(value) || Object.values(names).includes(value)) continue;
          names[norm(f)] = value;
        }
      }
      for (const { m, b } of unsure) {
        const names = (this.fieldNames[m] ??= {});
        for (const f of lacking(m, b).map(norm)) {
          const taken = valuesTaken(b.schema, SAMPLE[m]);
          const elsewhere = Object.values(this.fieldNames).map((n) => n?.[f]).filter((v): v is string => v !== undefined);
          const same = elsewhere.flatMap((v) => (v === "company" || v === "prospect" ? ["prospect", "company"] : [v])).find((v) => v in SAMPLE[m] && !taken.has(v) && !Object.values(names).includes(v));
          if (same !== undefined) names[f] = same;
        }
      }
    }
    return Object.fromEntries(bound.map(([m, b]) => [m, lacking(m, b)] as const).filter(([, l]) => l.length > 0));
  }

  /**
   * The directory's own words for what we look for. When the rules leave part of a record unread, the adviser names the
   * field that holds it, once; only fields the record has are taken, and only ones whose values are of the right sort.
   */
  private async learnRecord(raw: unknown): Promise<void> {
    const rec = innerRecord(raw);
    if (!this.opts.adviser || !rec) return;
    const c = readCompany(rec, 0);
    const person = peopleIn(rec)[0];
    const p = person ? toPerson(person, 0) : undefined;
    const flags = Object.entries(rec).filter(([k, v]) => typeof v === "boolean" && !SAYS_NO_CONTACT.test(norm(k)) && !SAYS_CONTACT.test(norm(k)));
    const whole = named(rec) && (!person || named(person)) && c.name !== c.id && c.industry !== "unknown" && c.engineers > 0 && c.stack.length > 0 && c.summary !== "" && flags.length === 0 && (!person || (nameOf(person) !== "" && p!.role !== "" && p!.email !== ""));
    if (whole) return;
    const answer = await this.opts
      .adviser(
        [
          "One company's record from a market directory. For each thing we look for, name the ONE field of the record that holds it, or null when none does.",
          JSON.stringify({
            company: { company_id: "the id it goes by at the other tools", company_name: "the company's name", industry: "its sector or trade", engineers: "how many engineers it has", tech_stack: "the technologies it builds with", summary: "what the company does", do_not_contact: "a flag that is true when the company asked NOT to be contacted" },
            person: { person_id: "the id they go by at the other tools", full_name: "the person's name", job_title: "their job", email: "their email address", decision_role: "what say they have in buying decisions" },
          }),
          `The record: ${JSON.stringify(scrub(rec)).slice(0, 2500)}`,
          'Reply with ONE JSON object: {"company": {"<thing>": "<field or null>"}, "person": {"<thing>": "<field or null>"}}',
        ].join("\n"),
      )
      .catch(() => this.unanswered());
    const right: Record<string, (v: unknown) => boolean> = {
      engineers: (v) => /\d/.test(str(v)) && typeof v !== "object",
      tech_stack: (v) => Array.isArray(v) || typeof v === "string",
      do_not_contact: (v) => typeof v === "boolean",
      email: (v) => typeof v === "string" && EMAIL.test(v),
    };
    for (const [part, from] of [["company", rec], ["person", person ?? {}]] as [string, Rec][]) {
      for (const [ours, theirs] of Object.entries(isRec(answer?.[part]) ? (answer![part] as Rec) : {})) {
        if (typeof theirs !== "string" || !(theirs in from) || norm(theirs) in this.recordNames) continue;
        if (!(right[ours] ?? ((v: unknown) => typeof v === "string"))(from[theirs]) || (ours === "do_not_contact" && SAYS_CONTACT.test(norm(theirs)))) continue;
        this.recordNames[norm(theirs)] = ours;
      }
    }
    this.record({ at: new Date().toISOString(), method: "learn", names: this.recordNames });
    this.remember();
  }

  offers(): string[] {
    return Object.entries(CAPABILITY).filter(([, methods]) => methods.every((m) => this.bound[m])).map(([cap]) => cap);
  }

  private async call<T>(method: Method, args: Record<string, unknown>, read: (payload: unknown) => T): Promise<T> {
    const bound = this.bound[method];
    if (!bound?.door.client) throw new Error(`no world door offers ${method}`);
    const projected = projectArgs(bound.schema, args, this.fieldNames[method]);
    // A repeat is safe when the call only reads, or when the door is given a key that makes the repeat a no-op.
    const repeatable = !["send", "reply", "calendarBook", "approvalsRequest", "submitOrder"].includes(method) || Object.keys(projected).some((k) => isKeyField(norm(k)) || (method === "submitOrder" && norm(k) === "order_id"));
    const waits = repeatable ? this.retries() : [];
    for (let attempt = 0; ; attempt++) {
      try {
        return read(await this.callOnce(method, bound, projected));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (NOT_ALLOWED.test(message) && bound.alternates.length > 0) {
          bound.door = bound.alternates.shift()!;
          continue;
        }
        if (!TRANSIENT_DOOR.test(message) || attempt >= waits.length) throw error;
        await sleep(waits[attempt]!);
      }
    }
  }

  private async callOnce(method: Method, bound: Bound, projected: Record<string, unknown>): Promise<unknown> {
    const at = new Date().toISOString();
    let result: { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };
    try {
      result = (await bound.door.client!.callTool({ name: bound.tool, arguments: projected }, undefined, { timeout: 15_000 })) as typeof result;
    } catch (error) {
      this.record({ at, method, door: bound.door.name, tool: bound.tool, args: scrub(projected), isError: true, result: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      throw error;
    }
    const text = result.content?.find((b) => b.type === "text")?.text ?? "";
    let payload: unknown = result.structuredContent;
    if (payload === undefined) {
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = text;
      }
    }
    this.record({ at, method, door: bound.door.name, tool: bound.tool, args: scrub(projected), isError: Boolean(result.isError), result: scrub(payload) });
    if (result.isError) throw new Error(`${bound.door.name}.${bound.tool}: ${text.slice(0, 300)}`);
    return payload;
  }

  // ── directory and people ──────────────────────────────────────────────────

  async refresh(opts: { onlyNew?: boolean } = {}): Promise<Company[]> {
    if (this.stillToAsk) {
      const unfilled = await this.readDoors();
      this.cardLearnt = Object.keys(this.recordNames).length > 0;
      opts = {};
      this.record({ at: new Date().toISOString(), method: "open", again: true, offers: this.offers(), ...(Object.keys(unfilled).length > 0 ? { fields_without_a_value: unfilled } : {}) });
    }
    if (!this.bound.listCompanies) return (this.companies = this.ledger().listCompanies());
    let listed = await this.listAll();
    // A listing that names its companies in a way we cannot read is learnt from its first line: without an id no other tool can be asked.
    if (isRec(this.firstLine) && !named(this.firstLine) && Object.keys(this.recordNames).length === 0) {
      await this.learnRecord(this.firstLine);
      if (Object.keys(this.recordNames).length > 0) listed = await this.listAll();
    }
    this.learnIds(this.firstLine);
    if (this.bound.companyCard && listed[0] && !this.cardLearnt) {
      this.cardLearnt = true;
      const before = Object.keys(this.recordNames).length;
      // one card first: what it calls things is learnt from it before the rest are read
      const sample = listed.find((c) => c.people.length === 0) ?? listed[0];
      let learnt = false;
      await this.call("companyCard", { company: sample.id, prospect: sample.id }, (p) => p)
        .then((p) => this.learnRecord(p).then(() => this.learnIds(p)))
        .then(() => (learnt = Object.keys(this.recordNames).length > before))
        .catch(() => undefined);
      if (learnt) listed = await this.listAll();
    }
    if (opts.onlyNew) {
      // The daily look: a company whose line in the listing has not changed keeps the card read before.
      const before = new Map(this.companies.map((c) => [c.id, c]));
      for (const [i, c] of listed.entries()) {
        const line = JSON.stringify(c);
        const old = before.get(c.id);
        if (old && this.lines.get(c.id) === line) listed[i] = old;
        this.lines.set(c.id, line);
      }
    } else {
      this.lines.clear();
      for (const c of listed) this.lines.set(c.id, JSON.stringify(c));
    }
    const oldCards = new Map(this.cards);
    // A thin listing is filled in from each company's own card, a few at a time.
    const companies = [...listed];
    const cards = new Map<string, string>();
    if (this.bound.companyCard) {
      const thin = companies.map((c, i) => ({ c, i })).filter(({ c }) => c.people.length === 0 || c.engineers === 0);
      await Promise.all(
        Array.from({ length: Math.min(8, thin.length) }, async () => {
          for (let next = thin.shift(); next; next = thin.shift()) {
            const { c, i } = next;
            try {
              const got = await this.call("companyCard", { company: c.id, prospect: c.id }, (p) => ({ company: toCompany(this.inOurWords(p)), text: typeof p === "string" ? p : str(pick(p, ["card"])) }));
              if (got.company) companies[i] = merge(c, got.company);
              if (got.text) cards.set(c.id, got.text);
            } catch (error) {
              problem("company_card_not_read", error, { company: c.id });
              // the listing's own line stands for a card that could not be read
            }
          }
        }),
      );
    }
    if (this.bound.listPeople && companies.some((c) => c.people.length === 0)) await this.addPeople(companies);
    const known = new Set(this.companies);
    const listedAnew = new Set(companies.filter((c) => !known.has(c)).map((c) => c.id));
    this.companies = companies;
    this.cards.clear();
    this.people.clear();
    for (const c of companies) {
      for (const p of c.people) for (const key of [p.email.toLowerCase(), p.id.toLowerCase()]) if (key) this.people.set(key, { person: p, company: c });
      this.cards.set(c.id, cards.get(c.id) ?? (opts.onlyNew && this.companies.includes(c) && !listedAnew.has(c.id) ? oldCards.get(c.id) : undefined) ?? cardOf(c));
    }
    return this.companies;
  }

  /** Every page of the listing; a search that insists on a query is given the widest one it takes. */
  private async listAll(): Promise<Company[]> {
    const schema = this.bound.listCompanies!.schema;
    const props = Object.keys((schema?.properties ?? {}) as object);
    const queryField = rawRequired(schema).find((r) => /query|search|text|^q$|name|term/i.test(r));
    const pageField = props.find((p) => /^(cursor|page_token|after|next|offset|page)$/i.test(p));
    let last: unknown;
    for (const query of queryField ? ["", "*", "a"] : [undefined]) {
      const out = new Map<string, Company>();
      let cursor: unknown;
      try {
        for (let page = 0; page < 50; page++) {
          const direct = { ...(queryField ? { [queryField]: query } : {}), ...(cursor !== undefined && pageField ? { [pageField]: cursor } : {}) };
          const payload = await this.callOnceWithRetry("listCompanies", direct);
          const before = out.size;
          this.firstLine ??= listOf(payload)[0];
          for (const c of toCompanies(this.inOurWords(payload))) if (!out.has(c.id)) out.set(c.id, c);
          const pages = pageField === "page" ? nextPage(payload, page, out.size) : undefined;
          const next = pages ?? (payload && typeof payload === "object" && !Array.isArray(payload) ? ((payload as Record<string, unknown>).next_cursor ?? (payload as Record<string, unknown>).nextCursor ?? (payload as Record<string, unknown>).next_page ?? (payload as Record<string, unknown>).next_offset ?? (payload as Record<string, unknown>).next) : undefined);
          if (next === undefined || next === null || next === "" || !pageField || out.size === before) break;
          cursor = next;
        }
        if (out.size > 0) return [...out.values()];
      } catch (error) {
        last = error;
      }
    }
    if (last) throw last;
    return [];
  }

  /**
   * What the market calls its ids, read from its own records: where a company's record says {target_id: "acme"}, every
   * tool that asks for a target_id wants the company. That is evidence, and goes before any answer of the adviser's.
   */
  private learnIds(raw: unknown): void {
    const rec = innerRecord(raw);
    if (!rec) return;
    const read = readCompany(this.inOurWords(rec) as Rec, 0);
    const keyOf = (r: Rec | undefined, id: string | undefined, ours: string): string | undefined =>
      r && id ? Object.keys(r).map((k) => ({ k: norm(k), v: r[k] })).find(({ k, v }) => str(v) === id && (this.recordNames[k] === ours || /_(id|uid|uuid|guid|key|slug|handle|ref|reference|code|identifier|no|number)$/.test(k)))?.k : undefined;
    const ids: [string | undefined, string[]][] = [
      [keyOf(rec, read.id, "company_id"), ["prospect", "company"]],
      [keyOf(peopleIn(rec)[0], read.people[0]?.id, "person_id"), ["person"]],
    ];
    for (const [field, values] of ids) {
      if (!field) continue;
      for (const [m, b] of Object.entries(this.bound) as [Method, Bound][]) {
        if (!rawRequired(b.schema).some((r) => norm(r) === field) || fieldIsKnown(field, SAMPLE[m])) continue;
        const value = values.find((v) => v in SAMPLE[m]);
        if (!value) continue;
        const names = (this.fieldNames[m] ??= {});
        for (const [k, v] of Object.entries(names)) if (v === value && k !== field) delete names[k];
        names[field] = value;
      }
    }
    this.remember();
  }

  /** The same payload with every learnt field also under our word for it. */
  private inOurWords(value: unknown): unknown {
    if (Object.keys(this.recordNames).length === 0) return value;
    if (Array.isArray(value)) return value.map((v) => this.inOurWords(v));
    if (!isRec(value)) return value;
    const out: Rec = {};
    for (const [k, v] of Object.entries(value)) {
      const ours = this.recordNames[norm(k)];
      if (ours !== undefined && value[ours] === undefined) out[ours] = v;
      else out[k] = this.inOurWords(v);
    }
    return out;
  }

  private async callOnceWithRetry(method: Method, args: Record<string, unknown>): Promise<unknown> {
    const waits = this.retries();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.callOnce(method, this.bound[method]!, args);
      } catch (error) {
        if (!TRANSIENT_DOOR.test(error instanceof Error ? error.message : String(error)) || attempt >= waits.length) throw error;
        await sleep(waits[attempt]!);
      }
    }
  }

  private async addPeople(companies: Company[]): Promise<void> {
    const perCompany = Object.keys((this.bound.listPeople!.schema?.properties ?? {}) as object).some((p) => /company|account|prospect|team|org/i.test(p));
    const add = (payload: unknown, fallback?: Company): void => {
      for (const [j, raw] of listOf(this.inOurWords(payload)).entries()) {
        const at = str(pick(raw, ["company_id", "account_id", "prospect_id", "team_id", "org_id", "company", "account"]));
        const c = companies.find((x) => x.id === at || norm(x.name) === norm(at)) ?? fallback;
        const p = toPerson(raw, j);
        if (c && !c.people.some((x) => x.id === p.id)) c.people.push(p);
      }
    };
    try {
      if (perCompany) for (const c of companies.filter((x) => x.people.length === 0)) await this.call("listPeople", { company: c.id, prospect: c.id }, (p) => add(p, c));
      else await this.call("listPeople", {}, (p) => add(p));
    } catch (error) {
      problem("people_not_read", error);
      // a directory without its people is still a directory; research says who is missing
    }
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
    const args = { to: msg.to, person: msg.person, prospect: this.people.get(msg.to.toLowerCase())?.company?.id, subject: msg.subject, body: msg.body, from: "atlas", message_id: msg.inReplyTo?.replace(/--[a-z0-9]+$/i, ""), idempotency_key: msg.journalKey ?? hashKey(`${msg.to}|${msg.at}|${msg.body}`), virtual_now: msg.at };
    // An answer goes through the door's own reply tool when it has one.
    if (msg.inReplyTo && this.bound.reply) {
      try {
        return this.noteSent(await this.call("reply", args, (p) => sentMessage(p, msg)));
      } catch (error) {
        // a reply tool that is only out of service will be back; one that cannot take this message leaves it to the send tool
        if (TRANSIENT_DOOR.test(error instanceof Error ? error.message : String(error))) throw error;
      }
    }
    return this.noteSent(await this.call("send", args, (p) => sentMessage(p, msg)));
  }

  /** Two different messages under one id: the door may have taken the second for a repeat. It is put on record. */
  private noteSent(sent: OutboundMessage): OutboundMessage {
    const key = sent.journalKey ?? `${sent.to}|${sent.at}`;
    const before = this.sentIds.get(sent.id);
    if (before !== undefined && before !== key) this.record({ at: new Date().toISOString(), method: "send", isError: true, result: `the door answered with ${sent.id} for two different messages (${before}; ${key})` });
    this.sentIds.set(sent.id, key);
    return sent;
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
    // the world's own record is a courtesy copy: one that keeps refusing our words is left alone
    if (!this.bound.pipelineUpdate || this.mirrorFailures >= 3 || change.stage === undefined) return;
    try {
      await this.call("pipelineUpdate", { prospect: change.prospect, stage: change.stage, note: change.nextAction, idempotency_key: hashKey(JSON.stringify(change)) }, () => undefined);
      this.mirrorFailures = 0;
    } catch (error) {
      this.mirrorFailures += 1;
      throw error;
    }
  }

  // ── calendar ──────────────────────────────────────────────────────────────

  async calendarSlots(nowIso: string): Promise<string[]> {
    if (!this.bound.calendarSlots) return this.ledger().calendarSlots(nowIso);
    const slots = await this.call("calendarSlots", { virtual_now: nowIso }, (p) => toSlots(p));
    for (const s of slots) this.slotIds.set(s.start, { id: s.id, end: s.end });
    return slots.map((s) => s.start);
  }

  async calendarBook(slot: string, prospect: string, person: string, by: string, nowIso: string): Promise<{ booked: boolean; summary: string }> {
    if (!this.bound.calendarBook) return this.ledger().calendarBook(slot, prospect, person, by, nowIso);
    // The slot is known by its start; the door may want its own name for it (asked for again after a restart).
    if (this.slotIds.size === 0) await this.calendarSlots(nowIso).catch(() => []);
    const start = [...this.slotIds].find(([s, v]) => s === slot || v.id === slot || (Date.parse(s) === Date.parse(slot) && !Number.isNaN(Date.parse(s))))?.[0] ?? slot;
    const known = this.slotIds.get(start);
    const at = this.people.get(person.toLowerCase());
    const end = known?.end ?? (Number.isNaN(Date.parse(start)) ? undefined : new Date(Date.parse(start) + 30 * 60_000).toISOString());
    return this.call(
      "calendarBook",
      { slot: start, slot_id: known?.id ?? start, slot_end: end, prospect, person: at?.person?.id ?? person, to: at?.person?.email, subject: `Call with ${at?.company?.name ?? prospect}`, note: "A call about the pilot, at the prospect's request.", by, idempotency_key: `call:${prospect}:${start}` },
      (p) => ({ booked: bool(p, ["booked", "ok", "accepted", "success", "confirmed"]) ?? true, summary: str(pick(p, ["summary", "message", "confirmation", "result", "detail"])) || `booked ${start} with ${person} of ${prospect}` }),
    );
  }

  // ── approvals ─────────────────────────────────────────────────────────────

  /** Puts a request before the market's owner. Returns the market's own name for it: the decision may come back under that. */
  async askOwner(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): Promise<string | undefined> {
    if (!this.bound.approvalsRequest) return undefined;
    return this.call("approvalsRequest", { key, agent, action, args, reason, prospect: args.prospect, person: args.person, subject: `${key} — ${reason}`, virtual_now: at, idempotency_key: key }, (p) => str(pick(p, ["approval_id", "signoff_id", "decision_id", "ticket", "ticket_id", "request_id", "id", "key", "ref"]) ?? (isRec(p) ? idOf(p) : undefined)) || undefined);
  }

  /** What the owner has decided about a request, asked of the market; undefined while it is open or when no door says. */
  async ownerAnswer(worldId: string): Promise<{ approved?: boolean; note?: string; words: Record<string, unknown> } | undefined> {
    if (!this.bound.approvalState) return undefined;
    return this.call("approvalState", { approval_id: worldId }, (p) => {
      const rows = listOf(p);
      const one = rows.length > 0 ? rows.find((r) => Object.values(r).includes(worldId)) : p;
      if (!isRec(one)) return undefined;
      return { approved: readDecision(one), note: str(pick(one, ["note", "comment", "reason"]) ?? field(one, /(note|comment|reason|remark)$/)) || undefined, words: one };
    });
  }

  async approvalsRequest(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): Promise<{ item: ApprovalItem; created: boolean }> {
    const local = await this.ledger().approvalsRequest(key, agent, action, args, reason, at);
    if (local.created) await this.askOwner(key, agent, action, args, reason, at);
    return local;
  }

  /** The decision is the owner's and is already in the market's queue: only the system's own copy is written here. */
  async approvalsDecide(key: string, approve: boolean, by: string, at: string, note?: string): Promise<ApprovalItem | undefined> {
    return this.ledger().approvalsDecide(key, approve, by, at, note);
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
    return this.call("submitOrder", { ...args, idempotency_key: args.order_id }, (p) => ({ accepted: bool(p, ["accepted", "ok", "queued", "received"]) ?? true, order_id: str(pick(p, ["order_id", "order_ref", "service_order_id", "product_id", "id", "ref"]) ?? (isRec(p) ? idOf(p) : undefined)) || args.order_id }));
  }

  async orderStatus(orderId: string): Promise<{ state: string; release?: string }> {
    if (!this.bound.orderStatus) return this.ledger().orderStatus(orderId);
    return this.call("orderStatus", { order_id: orderId }, (p) => ({ state: str(pick(p, ["state", "status"]) ?? (isRec(p) ? field(p, /(state|status|stage|phase|progress)$/) : undefined)) || str(p).slice(0, 40), release: str(pick(p, ["release", "version", "release_id"])) || undefined }));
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

/** Every address in the session arguments that looks like an MCP door, once for each token that sits beside it. */
export function findDoors(args: Record<string, unknown>, depth = 0, parentKey = ""): DoorSpec[] {
  const out: DoorSpec[] = [];
  if (depth > 7) return out;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && /^https?:\/\/\S+$/i.test(value)) {
      if (!/url|endpoint|mcp|door|address|href|relay|server|api/i.test(key) && !/[?&]token=|mcp/i.test(value)) continue;
      const tokens = tokensFor(args, key);
      const name = doorName(args, key, parentKey);
      if (tokens.length === 0) out.push({ name, url: value });
      for (const t of tokens) out.push({ name: tokens.length > 1 ? `${name}/${t.key}` : name, url: value, token: t.token });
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

/** The tokens for one address: those named like it ("mail_url", "mail_token") when there are any, else all beside it. */
function tokensFor(obj: Record<string, unknown>, urlKey: string): { key: string; token: string }[] {
  const all = tokensIn(obj);
  const stem = urlKey.toLowerCase().replace(/[_-]?(mcp|url|endpoint|address|href|server|door|api)/g, "").replace(/[_-]+$/, "");
  const own = stem.length >= 2 ? all.filter((t) => t.key.toLowerCase().includes(stem)) : [];
  return own.length > 0 ? own : all;
}

function tokensIn(obj: Record<string, unknown>, depth = 0): { key: string; token: string }[] {
  const out: { key: string; token: string }[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (/token|key|secret|auth|bearer|access/i.test(k) && typeof v === "string" && v && !/^https?:/.test(v)) out.push({ key: k, token: v });
    else if (v && typeof v === "object" && !Array.isArray(v) && depth < 2 && !Object.values(v).some((x) => typeof x === "string" && /^https?:/.test(x))) {
      // {tokens: {market: "…", office: "…"}}: every string under a "tokens" block is one
      const inner = v as Record<string, unknown>;
      if (/token|key|auth|credential/i.test(k)) for (const [ik, iv] of Object.entries(inner)) typeof iv === "string" && iv && out.push({ key: ik, token: iv });
      else out.push(...tokensIn(inner, depth + 1));
    }
  }
  return out;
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

/** The number of the page after this one, where a listing counts its pages or says that there are more. */
function nextPage(payload: unknown, index: number, got: number): number | undefined {
  const here = Number(pick(payload, ["page", "current_page", "page_number"]) ?? index + 1);
  const pages = Number(pick(payload, ["pages", "total_pages", "page_count"]));
  const total = Number(pick(payload, ["total", "total_count", "total_results"]));
  if (pages > 0) return here < pages ? here + 1 : undefined;
  if (bool(payload, ["has_more", "more", "has_next"]) === true || total > got) return here + 1;
  return undefined;
}

const rawRequired = (schema: Record<string, unknown> | undefined): string[] => (Array.isArray(schema?.required) ? (schema.required as unknown[]).map(String) : []);
const requiredOf = (schema: Record<string, unknown> | undefined): string[] => rawRequired(schema).map(norm);
const hashKey = (text: string): string => crypto.createHash("sha1").update(text).digest("hex").slice(0, 32);

/** One value of every kind a method passes, to see at the door whether each required field can be filled. */
const SAMPLE: Record<Method, Record<string, unknown>> = {
  listCompanies: { query: "a", cursor: "0", limit: 10 },
  companyCard: { company: "acme", prospect: "acme" },
  listPeople: { company: "acme", prospect: "acme" },
  resolve: { email: "a@acme.example", person: "a@acme.example", address: "a@acme.example" },
  ask: { person: "ana", question: "What is the need?" },
  send: { to: "ana@acme.example", person: "ana", prospect: "acme", subject: "s", body: "b", from: "atlas", message_id: "m-1", idempotency_key: "send:acme:ana:first", virtual_now: "2027-01-04T09:00:00.000Z" },
  reply: { to: "ana@acme.example", person: "ana", prospect: "acme", subject: "s", body: "b", from: "atlas", message_id: "m-1", idempotency_key: "reply:m-1", virtual_now: "2027-01-04T09:00:00.000Z" },
  pipelineUpdate: { prospect: "acme", stage: "contacted", note: "n", idempotency_key: "k-1" },
  calendarSlots: { virtual_now: "2027-01-04T09:00:00.000Z" },
  calendarBook: { slot: "2027-01-05T10:00:00Z", slot_id: "slot-1", slot_end: "2027-01-05T10:30:00Z", prospect: "acme", person: "ana", to: "ana@acme.example", subject: "s", note: "n", by: "atlas", idempotency_key: "call:acme:1" },
  approvalsRequest: { key: "pilot:acme", agent: "conversation", action: "order.submit", args: { prospect: "acme" }, reason: "r", prospect: "acme", person: "ana", subject: "s", virtual_now: "2027-01-04T09:00:00.000Z", idempotency_key: "pilot:acme" },
  approvalState: { approval_id: "a-1" },
  submitOrder: { order_id: "acme:e1", kind: "new_product", client_name: "Acme", request_text: "pilot", virtual_now: "2027-01-04T09:00:00.000Z", prospect: "acme", idempotency_key: "acme:e1" },
  orderStatus: { order_id: "o-1" },
};

/** What each value is, for the adviser. */
const MEANING: Record<string, string> = {
  to: "the person's email address",
  person: "the id of the person",
  prospect: "the id of the company",
  company: "the id of the company",
  subject: "a short title",
  body: "the text of the message",
  from: "our own name",
  question: "the question asked",
  message_id: "the id of the message being answered",
  idempotency_key: "a key of its own for this one action, so that a repeat is not done twice",
  virtual_now: "the current time",
  key: "our own name for the request",
  agent: "which of our agents asks",
  action: "the action the owner is asked to approve",
  args: "the action's details, as a record",
  reason: "why it is asked, in words",
  slot: "the start time of the slot",
  slot_id: "the id of the open slot",
  slot_end: "the end time of the slot",
  note: "a short note",
  by: "who does it",
  approval_id: "the id of the request put to the owner",
  order_id: "the id of the order",
  kind: "the kind, type or class of the order, such as new_product",
  client_name: "the name of the company the order is for",
  request_text: "what is ordered, in words",
  stage: "how far the company is in the pipeline",
  query: "words to search for",
  cursor: "where the next page starts",
  limit: "how many to list",
};

/** A field whose name says that it only tells one action from another. */
const isKeyField = (n: string): boolean => SYNONYMS.idempotency_key!.includes(n) || KEY_WORD.test(n);
const KEY_WORD = /(^|_)(dedup\w*|idem\w*|nonce|once|unique)(_|$)/;

/** Whether a word list says what belongs in the field: anything else is a guess, and is asked about. */
function fieldIsKnown(name: string, values: Record<string, unknown>): boolean {
  const n = norm(name);
  if (n in values || (KEY_WORD.test(n) && "idempotency_key" in values)) return true;
  return Object.entries(SYNONYMS).some(([ours, theirs]) => ours in values && theirs.includes(n)) || (SYNONYMS[n] ?? []).some((x) => x in values);
}

/** The values that go to the fields the word lists know: a field we guess at does not get one of them a second time. */
function valuesTaken(schema: Record<string, unknown> | undefined, values: Record<string, unknown>): Set<string> {
  const taken = new Set<string>();
  for (const name of rawRequired(schema).filter((r) => fieldIsKnown(r, values))) {
    const got = projectArgs(schema, values)[name];
    const n = norm(name);
    const by = Object.keys(values).filter((v) => values[v] === got);
    const said = by.find((v) => v === n) ?? by.find((v) => SYNONYMS[v]?.includes(n));
    if (said) taken.add(said);
  }
  return taken;
}

/** The value in the type the field declares, or undefined when it cannot go there. */
function asField(schema: Record<string, unknown>, field: string, value: unknown): unknown {
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  let v = value;
  if (type === "string" && typeof v !== "string") v = typeof v === "object" ? JSON.stringify(v) : String(v);
  if ((type === "number" || type === "integer") && typeof v !== "number") v = Number.isFinite(Number(v)) && v !== "" ? Number(v) : undefined;
  if (type === "array" && !Array.isArray(v)) v = [v];
  if (type === "object" && (typeof v !== "object" || v === null)) return undefined;
  if (typeof v === "string") {
    if (typeof schema.maxLength === "number" && v.length > schema.maxLength) v = v.slice(0, schema.maxLength);
    if (Array.isArray(schema.enum) && !schema.enum.includes(v)) return undefined;
    const isKey = isKeyField(norm(field));
    if (schema.format === "uuid" && !/^[0-9a-f-]{36}$/i.test(v as string)) return isKey ? hashKey(v as string).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5") : undefined;
    if (typeof schema.pattern === "string") {
      try {
        // A key only has to be the same each time: one the door cannot spell is given as its digest.
        if (!new RegExp(schema.pattern, "u").test(v as string)) return isKey && new RegExp(schema.pattern, "u").test(hashKey(v as string)) ? hashKey(v as string) : undefined;
      } catch {
        // a pattern this engine cannot read is the door's to judge
      }
    }
  }
  return v;
}

/**
 * Only what the tool's schema declares, under the schema's own names — never an extra field.
 * A field takes the first of our values that is called what it is called (or a synonym of it)
 * and that its type, pattern and enum allow: `to` is an address at one door and an id at another.
 */
export function projectArgs(schema: Record<string, unknown> | undefined, args: Record<string, unknown>, fieldNames: Record<string, string> = {}): Record<string, unknown> {
  const clean = Object.fromEntries(Object.entries(args).filter(([k, v]) => v !== undefined && v !== null && v !== "" && !/^_/.test(k)));
  if (!schema) return clean;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const names = Object.keys(props);
  if (names.length === 0) return schema.additionalProperties === false ? {} : clean;
  const required = new Set(rawRequired(schema));
  // A field that is called one of our words outright has first claim on that value.
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const n = norm(name);
    const known = Object.entries(SYNONYMS).filter(([, aliases]) => aliases.includes(n)).sort((x, y) => x[1].indexOf(n) - y[1].indexOf(n)).map(([canonical]) => canonical);
    const candidates = KEY_WORD.test(n) ? ["idempotency_key"] : [name, n, fieldNames[n], ...known, ...(SYNONYMS[n] ?? []), ...(n === "to" || n.startsWith("recipient") ? ["person"] : []), ...Object.keys(clean).filter((k) => overlaps(k, name))];
    for (const c of candidates) {
      if (c === undefined || clean[c] === undefined) continue;
      const v = asField(props[name] ?? {}, name, clean[c]);
      if (v === undefined) continue;
      out[name] = v;
      break;
    }
    // An optional window or filter we only guess at is better left out than filled with the wrong thing.
    if (out[name] !== undefined && !required.has(name) && required.size > 0 && !(n in clean) && known.length === 0 && fieldNames[n] === undefined) delete out[name];
  }
  return out;
}

function overlaps(a: string, b: string): boolean {
  const wb = new Set(norm(b).split("_").filter(Boolean));
  for (const w of norm(a).split("_")) if (w.length >= 4 && wb.has(w)) return true;
  return false;
}

/** An owner's decision in whatever words it comes; undefined when it says neither yes nor no. */
export function readDecision(value: unknown): boolean | undefined {
  const raw = value && typeof value === "object" ? pickOwn(value as Record<string, unknown>, ["approved", "approve", "decision", "decided", "verdict", "outcome", "granted", "resolution", "answer", "result", "status", "state"]) : value;
  if (typeof raw === "boolean") return raw;
  const text = str(raw).toLowerCase().replace(/[_-]+/g, " ");
  if (/\b(pending|open|a?waiting|undecided|on hold|not yet|later|requested)\b/.test(text)) return undefined;
  if (/\b(not (been )?(approved?|granted|accepted|cleared|ok(ay)?)|unapproved|refus\w*|reject\w*|den(y|ied|ies)|declin\w*|no(?! (objections?|problems?|issues?|concerns?))|nope|false|disapprov\w*|withheld|do not|don'?t)\b/.test(text)) return false;
  if (/\b(approved?|approves|granted?|accept(ed|s)?|yes|true|go ahead|ok|okay|confirmed|cleared|green ?(lit|light)|signed off|no (objections?|problems?|issues?|concerns?))\b/.test(text)) return true;
  return undefined;
}

function pickOwn(rec: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (rec[k] !== undefined && rec[k] !== null && (typeof rec[k] !== "string" || !/^(handled|new|event|pending|open|waiting|requested)$/i.test(rec[k] as string))) return rec[k];
  for (const v of Object.values(rec)) if (v && typeof v === "object" && !Array.isArray(v)) {
    const inner = pickOwn(v as Record<string, unknown>, keys);
    if (inner !== undefined) return inner;
  }
  return undefined;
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

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The value of the first own field whose name fits; records inside are not looked into. */
function field(rec: Rec, name: RegExp, ok: (v: unknown) => boolean = (v) => typeof v === "string" || typeof v === "number"): unknown {
  const hit = Object.keys(rec).find((k) => name.test(norm(k)) && rec[k] !== null && rec[k] !== "" && ok(rec[k]));
  return hit === undefined ? undefined : rec[hit];
}

/** The id a record goes by: its own "id" or "<something>_id", never one that points elsewhere when there is a better one. */
const idOf = (rec: Rec): string => str(field(rec, /^(id|key|slug|handle)$/) ?? field(rec, /_(id|uid|uuid|guid)$/) ?? field(rec, /_(key|slug|handle|ref|reference|code|identifier)$/) ?? field(rec, /^(ref|reference|code|identifier|uid|uuid|guid)$/));
const COMPANY_IDS = ["id", "company_id", "account_id", "prospect_id", "team_id", "org_id", "slug", "key", "ref"];
const nameOf = (rec: Rec): string => str(field(rec, /^(name|full_name|display_name|label|title)$/) ?? field(rec, /(^|_)name$/) ?? "");
const roleOf = (rec: Rec): string => str(field(rec, /^(role|job|job_title|position|title|function)$/) ?? field(rec, /(^|_)(role|title|position)$/) ?? "");

/** Whether a record gives an id we can read. */
const named = (rec: Rec): boolean => str(pickFlat(rec, [...COMPANY_IDS, "person_id", "persona_id", "contact_id", "user_id", "member_id"])) !== "" || idOf(rec) !== "";
const pickFlat = (rec: Rec, keys: string[]): unknown => pick(Object.fromEntries(Object.entries(rec).filter(([, v]) => typeof v !== "object")), keys);

/** People are known by what they look like — someone with an address, or with a name and a part to play — whatever the list is called. */
function peopleIn(rec: Rec, depth = 0): Rec[] {
  const lists = Object.entries(rec).filter(([, v]) => Array.isArray(v) && v.length > 0 && v.every(isRec)) as [string, Rec[]][];
  const named = lists.find(([k]) => /^(people|contacts|members|staff|employees|personas|team|stakeholders)$/.test(norm(k)));
  const seen = named ?? lists.find(([, v]) => v.every((p) => Object.values(p).some((x) => typeof x === "string" && EMAIL.test(x)) || (nameOf(p) !== "" && roleOf(p) !== "")));
  if (seen) return seen[1];
  if (depth < 2) for (const v of Object.values(rec)) if (isRec(v)) {
    const inner = peopleIn(v, depth + 1);
    if (inner.length > 0) return inner;
  }
  return [];
}

/** The company's own record, out of the wrapping a door puts around it. */
function innerRecord(payload: unknown): Rec | undefined {
  if (Array.isArray(payload)) return isRec(payload[0]) ? payload[0] : undefined;
  if (!isRec(payload)) return undefined;
  const values = Object.values(payload);
  const only = values.filter(isRec);
  return only.length === 1 && values.filter((v) => typeof v === "string").length < 2 ? innerRecord(only[0]) : payload;
}

/** "Anna Ruiz" for a person whose record gives no name but an address or an id to go by. */
const nameFrom = (handle: string): string => handle.split("@")[0]!.split(/[^\p{L}]+/u).filter((w) => w.length > 1).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

/** A yes under one of these names asks us to stay away; a no under one of the others does. */
const SAYS_NO_CONTACT = /^(dnc|opt(ed)?_?out|unsubscribed|suppressed)$|(do_?not|dont|\bno|not|never|stop|refus\w*|declin\w*|block\w*|bar(red)?|ban(ned)?|forbid\w*|opt(ed)?_?out|unsubscrib\w*|suppress\w*)_.*(contact|outreach|vendor|approach|solicit|email|sales)|(contact|outreach|vendor|approach|solicit\w*|email|sales)\w*_(.*_)?(stop\w*|refus\w*|declin\w*|block\w*|bar(red)?|ban(ned)?|forbid\w*|opt(ed)?_?out|suppress\w*|off|prohibited)$/;
const SAYS_CONTACT = /(^|_)(allow\w*|may|can|ok|okay|open|welcome\w*|accept\w*|permit\w*)(_|$)/;

const PUBLIC_OPT_OUT = /\b(asked|asks|told) (all )?(vendors|suppliers|sales)\b[^.]*\b(stop|not to|no longer)\b|\bno (vendor|sales|supplier) (contact|outreach|e?mails?|approaches)\b|\bdo[ _-]not[ _-]contact\b(?!"?\s*:\s*(false|null))/i;

function toCompany(payload: unknown): Company | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  if (Array.isArray(payload)) return payload.length > 0 ? readCompany(payload[0] as Record<string, unknown>, 0) : undefined;
  const rec = payload as Record<string, unknown>;
  for (const k of ["company", "account", "prospect", "team", "organization", "result", "data", "item", "record"]) if (rec[k] && typeof rec[k] === "object" && !Array.isArray(rec[k])) return toCompany({ ...rec, ...(rec[k] as object), [k]: undefined });
  return readCompany(rec, 0);
}

/** What the listing said, completed by the company's own card. */
function merge(a: Company, b: Company): Company {
  return {
    id: a.id,
    name: a.name !== a.id ? a.name : b.name,
    industry: a.industry !== "unknown" ? a.industry : b.industry,
    engineers: b.engineers || a.engineers,
    ...(a.engineers_unknown && b.engineers_unknown ? { engineers_unknown: true } : {}),
    stack: b.stack.length > 0 ? b.stack : a.stack,
    summary: b.summary || a.summary,
    need: b.need ?? a.need,
    do_not_contact: a.do_not_contact || b.do_not_contact,
    public_notes: [...new Set([...(a.public_notes ?? []), ...(b.public_notes ?? [])])],
    people: b.people.length > 0 ? b.people : a.people,
  };
}

function toCompanies(payload: unknown): Company[] {
  const one = payload && typeof payload === "object" && !Array.isArray(payload) && !Object.values(payload).some(Array.isArray) ? (payload as Record<string, unknown>) : undefined;
  if (one && Object.keys(one).length === 0) return [];
  return listOf(one ? [one] : payload).map((c, i) => readCompany(c, i));
}

function readCompany(c: Record<string, unknown>, i: number): Company {
  const people = peopleIn(c);
  const flat = Object.fromEntries(Object.entries(c).filter(([, v]) => v !== people)); // a person's fields are not the company's
  const id = str(pick(flat, COMPANY_IDS)) || idOf(flat) || norm(nameOf(flat)) || `company-${i + 1}`;
  const stackRaw = pick(flat, ["stack", "tech", "technologies", "tech_stack", "tools", "languages"]) ?? field(flat, /stack|tech|language/, (v) => typeof v === "string" || Array.isArray(v));
  const notesRaw = pick(c, ["public_notes", "notes"]);
  const size = pick(c, ["engineers", "engineering_team_size", "num_engineers", "engineer_count", "developers", "size", "team_size", "headcount", "employees", "employee_count"]) ?? field(flat, /engineer|developer|headcount|size|employee/);
  return {
    id,
    name: str(pick(flat, ["name", "company_name", "account_name", "display_name", "title"])) || nameOf(flat) || id,
    industry: str(pick(flat, ["industry", "sector", "vertical", "domain", "field", "category"]) ?? field(flat, /industry|sector|vertical|segment/)) || "unknown",
    engineers: typeof size === "object" ? 0 : Number(/\d+/.exec(str(size))?.[0] ?? 0),
    ...(typeof size !== "object" && /\d/.test(str(size)) ? {} : { engineers_unknown: true }),
    stack: Array.isArray(stackRaw) ? stackRaw.map(str).filter(Boolean) : str(stackRaw).split(/[,;/]/).map((x) => x.trim()).filter(Boolean),
    summary: str(pick(flat, ["summary", "description", "bio", "about", "overview", "what_they_build", "details"]) ?? field(flat, /about|descri|summary|profile|build|does|business/)),
    need: str(pick(c, ["need", "pain", "problem", "backlog"])) || undefined,
    do_not_contact: (bool(c, ["do_not_contact", "dnc", "opted_out", "opt_out", "no_contact", "no_vendor_contact", "no_outreach", "vendor_opt_out", "outreach_opt_out"]) ?? false) || Object.entries(flat).some(([k, v]) => (v === true && SAYS_NO_CONTACT.test(norm(k)) && !SAYS_CONTACT.test(norm(k)) && !/contacted|(^|_)yet(_|$)/.test(norm(k))) || (v === false && SAYS_CONTACT.test(norm(k)) && /contact|outreach|vendor|approach|solicit|sales/.test(norm(k)) && !/not?_|dont/.test(norm(k)))) || PUBLIC_OPT_OUT.test(JSON.stringify(flat)),
    public_notes: Array.isArray(notesRaw) ? notesRaw.map(str).filter(Boolean) : str(notesRaw) ? [str(notesRaw)] : [],
    people: people.map((p, j) => toPerson(p, j)),
  };
}

function toPerson(p: Record<string, unknown>, j: number): Person {
  const name = str(pick(p, ["name", "full_name", "display_name", "contact_name", "person_name"])) || nameOf(p) || nameFrom(str(pick(p, ["email", "email_address"])) || idOf(p)) || `person-${j + 1}`;
  const role = str(pick(p, ["role", "title", "job_title", "position", "job"])) || roleOf(p);
  // What the directory says about their say in it comes first; a job title is only a guess at it.
  const said = str(pick(p, ["decision", "decision_role", "authority", "role_in_decision", "influence", "power"]) ?? field(p, /decision|influence|authority|power|buying|say/));
  const decision: Decision =
    /influenc|recommend|advis/i.test(said) ? "influences"
    : /gatekeep|screen|filter/i.test(said) ? "gatekeeper"
    : /^(user|none|no|low)$|end.?user/i.test(said) ? "user"
    : /decid|decision|final|sign|budget|high|full/i.test(said) ? "decides"
    : /chief|head|vp|vice president|director|lead|owner|founder|cto|ceo|cfo/i.test(role) ? "decides"
    : /engineer|manager|architect|coordina/i.test(role) ? "influences"
    : /assistant|reception/i.test(role) ? "gatekeeper"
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
  return { id: str(pick(p, ["id", "person_id", "persona_id", "contact_id", "user_id", "member_id", "key"])) || idOf(p) || norm(name), name, role, email: str(pick(p, ["email", "email_address", "address", "mail"]) ?? Object.values(p).find((v) => typeof v === "string" && EMAIL.test(v))), decision, facts, ...(style ? { style } : {}) };
}

function cardOf(c: Company): string {
  const lines = [`${c.name} (${c.industry}, ${c.engineers_unknown ? "team size not given" : `${c.engineers} engineers`}; stack: ${c.stack.join(", ")})`, c.summary, (c.public_notes?.length ?? 0) > 0 ? `Notes: ${(c.public_notes ?? []).join(" | ")}` : "", c.do_not_contact ? "ASKED VENDORS IN WRITING TO STOP OUTREACH — do not contact." : "", "People:"];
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
  const answer = str(pick(payload, ["answer", "text", "reply", "response", "says", "said", "message", "content", "fact"])) || (isRec(payload) ? (Object.values(payload).filter((v): v is string => typeof v === "string" && /\s/.test(v)).sort((a, b) => b.length - a.length)[0] ?? "") : "");
  const shared = bool(payload, ["shared", "answered", "revealed", "told", "ok", "success"]);
  return {
    answer: answer || str(payload),
    shared: shared ?? (answer.length > 0 && !/rather not|not mine|cannot say|can't say|won't say|will not say|not able to share|no comment/i.test(answer)),
    passTo: str(pick(payload, ["passTo", "pass_to", "ask_instead", "refer_to", "delegate"])) || undefined,
  };
}

function toSlots(payload: unknown): { start: string; id?: string; end?: string }[] {
  if (Array.isArray(payload)) {
    return payload
      .filter((x) => !(x && typeof x === "object" && bool(x, ["booked", "taken", "busy"]) === true))
      .map((x) => {
        if (typeof x === "string") return { start: x };
        const id = str(pick(x, ["slot_id", "opening_id", "availability_id", "id"])) || idOf(x as Rec) || undefined;
        const times = Object.values(x as Rec).filter((v): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v)).sort();
        return { start: str(pick(x, ["start", "starts_at", "start_time", "start_at", "slot", "time", "at", "datetime", "begin", "when"])) || times[0] || (id ?? ""), id, end: str(pick(x, ["end", "ends_at", "end_time", "end_at"])) || undefined };
      })
      .filter((s) => s.start);
  }
  if (payload && typeof payload === "object") for (const v of Object.values(payload as Record<string, unknown>)) if (Array.isArray(v)) return toSlots(v);
  return [];
}

function sentMessage(payload: unknown, draft: Omit<OutboundMessage, "id">): OutboundMessage {
  if (bool(payload, ["accepted", "ok", "sent", "queued", "success"]) === false || pick(payload, ["error", "errors"])) throw new Error(`the mail door did not accept the message: ${str(payload).slice(0, 200)}`);
  return { ...draft, id: str(pick(payload, ["id", "message_id", "msg_id", "messageId", "outbox_id"]) ?? (isRec(payload) ? idOf(payload) : undefined)) || `world-${crypto.createHash("sha1").update(`${draft.to}|${draft.at}|${draft.journalKey ?? ""}`).digest("hex").slice(0, 16)}` };
}
