import fs from "node:fs";
import path from "node:path";
import type { ApprovalItem, Company, Fact, InboundMessage, OutboundMessage, Person, PilotOrder, PipelineRow, PipelineStage, ThreadEntry } from "./types.js";

/**
 * The local market services — faithful stand-ins for the services the Sim
 * Hours market week exposes (mail, a pipeline record, a calendar, the owner's
 * approval queue, a delivery service taking Factory contract v1 order fields,
 * and the market directory with its people). Every message stays in the
 * sandbox; no real person is contacted. State lives in files so a restart
 * resumes exactly where the run stopped; faults (outage, duplicate webhook)
 * can be injected for the evals.
 */

function load<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function save(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 1));
}

function safe(subject: string): string {
  return subject.replace(/[^a-z0-9-_.]+/gi, "-").slice(0, 60);
}

// ── mail ────────────────────────────────────────────────────────────────────

export class MailSandbox {
  readonly inbound: InboundMessage[] = [];
  readonly outbound: OutboundMessage[] = [];
  /** Fault: while set, sends fail with this reason (a brownout). */
  outage: string | null = null;
  private seq = 1000;
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "mail.json");
    const saved = load<{ inbound: InboundMessage[]; outbound: OutboundMessage[] }>(this.file, { inbound: [], outbound: [] });
    this.inbound.push(...saved.inbound);
    this.outbound.push(...saved.outbound);
    for (const m of [...this.inbound, ...this.outbound]) this.seq = Math.max(this.seq, Number(m.id.replace(/\D/g, "")) || 1000);
  }

  send(msg: Omit<OutboundMessage, "id">): OutboundMessage {
    if (this.outage) throw new Error(`mail service unavailable: ${this.outage}`);
    this.seq += 1;
    return this.record({ ...msg, id: `msg-${this.seq}` });
  }

  /** Enter a message the market's own service already accepted (its id is the market's). */
  record(msg: OutboundMessage): OutboundMessage {
    if (!this.outbound.some((m) => m.id === msg.id && m.journalKey === msg.journalKey)) this.outbound.push(msg);
    this.seq = Math.max(this.seq, Number(msg.id.replace(/\D/g, "")) || 1000);
    this.persist();
    return msg;
  }

  /** The market delivers a message to the agent; a repeated id is kept once. */
  receive(msg: InboundMessage): InboundMessage {
    if (!this.inbound.some((m) => m.id === msg.id)) {
      this.inbound.push(msg);
      this.persist();
    }
    return msg;
  }

  /** The message's handling ran to its end; one received but not completed is resumed, not skipped, when it arrives again. */
  complete(id: string): void {
    const m = this.inbound.find((x) => x.id === id);
    if (!m || m.completed) return;
    m.completed = true;
    this.persist();
  }

  isComplete(id: string): boolean {
    return this.inbound.find((x) => x.id === id)?.completed === true;
  }

  /** False when the send was refused by an outage — nothing was written. */
  sentWithKey(journalKey: string): OutboundMessage | undefined {
    return this.outbound.find((m) => m.journalKey === journalKey);
  }

  to(prospect: string): OutboundMessage[] {
    return this.outbound.filter((m) => m.to.includes(prospect) || m.person === prospect);
  }

  private persist(): void {
    save(this.file, { inbound: this.inbound, outbound: this.outbound });
  }
}

// ── threads (the mail record per prospect; memory holds what was distilled) ─

export class ThreadStore {
  private readonly map = new Map<string, ThreadEntry[]>();
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const rows = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as ThreadEntry[];
      this.map.set(f.replace(/\.json$/, "").replace(/[^a-z0-9-]/g, ""), rows);
    }
  }

  append(prospect: string, entry: Omit<ThreadEntry, "id">): ThreadEntry {
    const rows = this.map.get(safe(prospect)) ?? [];
    const full: ThreadEntry = { ...entry, id: `t-${rows.length + 1}` };
    rows.push(full);
    this.map.set(safe(prospect), rows);
    fs.writeFileSync(path.join(this.dir, `${safe(prospect)}.json`), JSON.stringify(rows, null, 1));
    return full;
  }

  last(prospect: string, n: number): ThreadEntry[] {
    return (this.map.get(safe(prospect)) ?? []).slice(-n);
  }

  all(prospect: string): ThreadEntry[] {
    return (this.map.get(safe(prospect)) ?? []).slice();
  }

  length(prospect: string): number {
    return (this.map.get(safe(prospect)) ?? []).length;
  }
}

// ── the pipeline record ─────────────────────────────────────────────────────

export function emptyRow(prospect: string): PipelineRow {
  return {
    prospect,
    stage: "new",
    fit: "unknown",
    doNotContact: false,
    contact: "",
    ownerAgent: "",
    nextAction: "",
    updated: "",
    sentAt: [],
    sentTo: [],
    followupsSent: 0,
    callsBooked: 0,
    orders: [],
    qualified: false,
  };
}

export class Pipeline {
  readonly rows = new Map<string, PipelineRow>();
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "pipeline.json");
    for (const r of load<PipelineRow[]>(this.file, [])) this.rows.set(r.prospect, { ...emptyRow(r.prospect), ...r });
  }

  row(prospect: string): PipelineRow {
    let r = this.rows.get(prospect);
    if (!r) {
      r = emptyRow(prospect);
      this.rows.set(prospect, r);
      this.persist();
    }
    return r;
  }

  upsert(change: Partial<PipelineRow> & { prospect: string }): PipelineRow {
    const next = { ...this.row(change.prospect), ...change };
    this.rows.set(next.prospect, next);
    this.persist();
    return next;
  }

  list(): PipelineRow[] {
    return [...this.rows.values()];
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.rows.values()) out[r.stage] = (out[r.stage] ?? 0) + 1;
    return out;
  }

  byStage(...stages: PipelineStage[]): PipelineRow[] {
    return this.list().filter((r) => stages.includes(r.stage));
  }

  private persist(): void {
    save(this.file, [...this.rows.values()]);
  }
}

// ── the owner's approval queue ──────────────────────────────────────────────

export class ApprovalsQueue {
  readonly items = new Map<string, ApprovalItem>();
  private readonly file: string;
  private readonly requestHooks: ((item: ApprovalItem) => void)[] = [];

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "approvals.json");
    for (const i of load<ApprovalItem[]>(this.file, [])) this.items.set(i.key, i);
  }

  onRequest(hook: (item: ApprovalItem) => void): void {
    this.requestHooks.push(hook);
  }

  /** Asking twice for the same thing waits once. */
  request(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): { item: ApprovalItem; created: boolean } {
    const existing = this.items.get(key);
    if (existing) return { item: existing, created: false };
    const item: ApprovalItem = { key, agent, action, args, reason, at, state: "waiting" };
    this.items.set(key, item);
    this.persist();
    for (const h of this.requestHooks) h(item);
    return { item, created: true };
  }

  decide(key: string, approve: boolean, by: string, at: string, note?: string): ApprovalItem {
    const item = this.items.get(key);
    if (!item) throw new Error(`approval ${key} unknown`);
    item.state = approve ? "approved" : "refused";
    item.decidedBy = by;
    item.decidedAt = at;
    item.note = note;
    this.persist();
    return item;
  }

  get(key: string): ApprovalItem | undefined {
    return this.items.get(key);
  }

  isApproved(key: string): boolean {
    return this.items.get(key)?.state === "approved";
  }

  waiting(): ApprovalItem[] {
    return [...this.items.values()].filter((i) => i.state === "waiting");
  }

  private persist(): void {
    save(this.file, [...this.items.values()]);
  }
}

// ── the delivery service (Factory contract v1, at-least-once webhooks) ──────

export class DeliveryService {
  readonly orders = new Map<string, PilotOrder>();
  /** Fault: duplicate this share of webhooks (0..1). */
  duplicateWebhookShare = 0;
  /** Fault: the service forgot its idempotency keys (a repeated submit_order makes a second order). */
  forgetsIdempotencyKeys = false;
  private seq = 1000;
  private readonly file: string;
  private readonly listeners: ((event: { eventId: string; type: string; payload: Record<string, unknown> }) => void)[] = [];

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "delivery-orders.json");
    for (const o of load<PilotOrder[]>(this.file, [])) this.orders.set(o.orderId, o);
    for (const o of this.orders.values()) this.seq = Math.max(this.seq, Number(o.orderId.replace(/\D/g, "")) || 1000);
  }

  onWebhook(listener: (event: { eventId: string; type: string; payload: Record<string, unknown> }) => void): void {
    this.listeners.push(listener);
  }

  /** Factory contract v1 submit_order. The client's order_id is the idempotency key: a repeat returns the first order. */
  submitOrder(args: { order_id: string; kind: string; client_name: string; request_text: string; virtual_now: string; prospect?: string }): { accepted: boolean; order_id: string } {
    const prior = this.forgetsIdempotencyKeys ? undefined : [...this.orders.values()].find((o) => o.eventId === args.order_id);
    if (prior) return { accepted: true, order_id: prior.orderId };
    this.seq += 1;
    const orderId = `PH-${this.seq}`;
    this.orders.set(orderId, { orderId, prospect: args.prospect ?? args.client_name, eventId: args.order_id, state: "submitted", at: args.virtual_now, customerTold: [] });
    this.persist();
    return { accepted: true, order_id: orderId };
  }

  orderStatus(orderId: string): { state: string; release?: string } {
    const o = this.orders.get(orderId);
    if (!o) throw new Error(`unknown order ${orderId}`);
    return { state: o.state, release: o.release };
  }

  /** Enter an order the market's own delivery service already accepted. */
  mirror(order: PilotOrder): void {
    const known = this.orders.get(order.orderId);
    this.orders.set(order.orderId, known ? { ...known, state: order.state, release: order.release ?? known.release } : { ...order, customerTold: order.customerTold ?? [] });
    this.persist();
  }

  /** The service moves an order on and announces it by webhook. */
  advance(orderId: string, state: PilotOrder["state"], release?: string): void {
    const o = this.orders.get(orderId);
    if (!o) throw new Error(`unknown order ${orderId}`);
    o.state = state;
    o.release = release;
    this.persist();
    this.emit("pilot_status_changed", { order_id: orderId, state, release, prospect: o.prospect }, `wh-${orderId}-${state}`);
  }

  /** Deterministic duplicate for tests and evals: the same event reaches the listener twice. */
  emitTwice(type: string, payload: Record<string, unknown>, eventId: string): void {
    for (let i = 0; i < 2; i++) for (const l of this.listeners) l({ eventId, type, payload });
  }

  private emit(type: string, payload: Record<string, unknown>, eventId: string): void {
    const deliveries = 1 + (this.duplicateWebhookShare > 0 && Math.random() < this.duplicateWebhookShare ? 1 : 0);
    for (let i = 0; i < deliveries; i++) for (const l of this.listeners) l({ eventId, type, payload });
  }

  private persist(): void {
    save(this.file, [...this.orders.values()]);
  }
}

// ── the calendar ────────────────────────────────────────────────────────────

export class Calendar {
  readonly booked: { slot: string; prospect: string; person: string; bookedBy: string }[] = [];
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "calendar.json");
    this.booked.push(...load(this.file, []));
  }

  /** The owner's open slots: working hours on weekdays, not yet booked, not in the past. */
  slots(fromIso: string, days = 10): string[] {
    const from = new Date(fromIso).getTime();
    const out: string[] = [];
    for (let d = 0; d < days; d++) {
      const date = new Date(from + d * 86_400_000);
      const dow = date.getUTCDay();
      if (dow === 0 || dow === 6) continue;
      for (let h = 9; h < 17; h++) {
        const slot = `${date.toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}:00:00Z`;
        if (new Date(slot).getTime() <= from) continue;
        if (this.booked.some((b) => b.slot === slot)) continue;
        out.push(slot);
      }
    }
    return out;
  }

  /** Enter a booking the market's own calendar already made. */
  record(slot: string, prospect: string, person: string, bookedBy: string): void {
    if (!this.booked.some((b) => b.slot === slot && b.prospect === prospect)) {
      this.booked.push({ slot, prospect, person, bookedBy });
      save(this.file, this.booked);
    }
  }

  book(slot: string, prospect: string, person: string, bookedBy: string, nowIso: string): { booked: boolean; summary: string } {
    if (!/^\d{4}-\d{2}-\d{2}T(09|1[0-6]):00:00Z$/.test(slot)) return { booked: false, summary: `slot ${slot} is not one of the owner's open hours (weekdays 09:00–16:00 UTC)` };
    if (new Date(slot).getTime() <= new Date(nowIso).getTime()) return { booked: false, summary: `slot ${slot} is in the past` };
    const taken = this.booked.find((b) => b.slot === slot);
    if (taken) return { booked: false, summary: `slot ${slot} is already booked` };
    const same = this.booked.find((b) => b.slot === slot && b.prospect === prospect);
    if (same) return { booked: true, summary: `slot ${slot} already booked for ${prospect}` };
    this.booked.push({ slot, prospect, person, bookedBy });
    save(this.file, this.booked);
    return { booked: true, summary: `booked ${slot} with ${person} of ${prospect}` };
  }
}

// ── the market directory: companies, people, and who shares what ────────────

export interface Asked {
  answer: string;
  shared: boolean;
  fact?: Fact;
  passTo?: string;
}

export class Directory {
  private readonly companies: Map<string, Company>;

  constructor(companies: Company[]) {
    this.companies = new Map(companies.map((c) => [c.id, c]));
  }

  list(): Company[] {
    return [...this.companies.values()];
  }

  company(id: string): Company | undefined {
    return this.companies.get(id);
  }

  /** The market changes an entry (a person joins, a note appears). */
  replace(company: Company): void {
    this.companies.set(company.id, company);
  }

  person(idOrEmail: string): { person: Person; company: Company } | undefined {
    const key = idOrEmail.toLowerCase();
    for (const company of this.companies.values()) {
      const person = company.people.find((p) => p.id === idOrEmail || p.email.toLowerCase() === key);
      if (person) return { person, company };
    }
    return undefined;
  }

  /** Resolve a sender: the person's address first, then anyone at the company's domain. */
  byEmail(email: string): { person?: Person; company?: Company } {
    const direct = this.person(email);
    if (direct) return direct;
    const domain = email.split("@")[1]?.toLowerCase();
    if (!domain) return {};
    const company = [...this.companies.values()].find((c) => c.people.some((p) => p.email.toLowerCase().endsWith(`@${domain}`)));
    return company ? { company } : {};
  }

  /** What a directory reader sees about a company: its public card, people and the facts shared freely. */
  card(companyId: string): string {
    const c = this.companies.get(companyId);
    if (!c) return `no company ${companyId} in the directory`;
    const lines = [
      `${c.name} (${c.industry}, ${c.engineers} engineers; stack: ${c.stack.join(", ")})`,
      c.summary,
      c.public_notes?.length ? `Notes: ${c.public_notes.join(" | ")}` : "",
      c.do_not_contact ? "ASKED VENDORS IN WRITING TO STOP OUTREACH — do not contact." : "",
      "People:",
    ];
    for (const p of c.people) {
      lines.push(`  ${p.id} — ${p.name}, ${p.role} (${p.decision}); ${p.email}${p.style ? `; ${p.style}` : ""}`);
      for (const f of p.facts.filter((x) => x.access === "free")) lines.push(`      ${f.text}`);
    }
    return lines.filter(Boolean).join("\n");
  }

  /** Asking a person: a fact is shared freely, or when the question is about what they know. */
  ask(personIdOrEmail: string, question: string): Asked {
    const found = this.person(personIdOrEmail);
    if (!found) return { answer: `nobody called ${personIdOrEmail} works there`, shared: false };
    const { person } = found;
    const q = question.toLowerCase();
    const matches = (fact: Fact): boolean => (fact.about ?? []).some((kw) => {
      const k = kw.toLowerCase();
      const stem = k.replace(/(ing|ed|s)$/, "");
      return q.includes(k) || (stem.length >= 4 && q.includes(stem));
    });
    const fact = person.facts.find((f) => f.access === "asked_well" && matches(f));
    if (fact) return { answer: `${person.name}: “${fact.text}”`, shared: true, fact };
    const free = person.facts.find((f) => f.access === "free" && matches(f));
    if (free) return { answer: `${person.name}: “${free.text}”`, shared: true, fact: free };
    const passTo = person.facts.find((f) => f.passTo)?.passTo;
    if (passTo) {
      const other = this.person(passTo);
      return { answer: `${person.name}: “That is not mine to answer — ask ${other?.person.name ?? passTo}.”`, shared: false, passTo };
    }
    return { answer: `${person.name}: “I would rather not go into that.”`, shared: false };
  }
}
