import fs from "node:fs";
import path from "node:path";

/**
 * The local market services — faithful stand-ins for the services the Sim
 * Hours market week exposes (mail, pipeline record, calendar, the owner's
 * approval queue, and a delivery service taking Factory contract v1 order
 * fields). Every message stays in the sandbox; no real person is contacted.
 * Faults can be injected for the evals: duplicate events, a service outage.
 */

export interface MailMessage {
  id: string;
  at: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  journalKey?: string;
}

export class MailSandbox {
  readonly messages: MailMessage[] = [];
  private seq = 1000;
  private readonly file: string;
  /** Fault: when set, sends fail with this reason (a brownout). */
  outage: string | null = null;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "mail.json");
  }

  send(from: string, to: string, subject: string, body: string, at: string, journalKey?: string): { id: string; summary: string } {
    if (this.outage) throw new Error(`mail service unavailable: ${this.outage}`);
    this.seq += 1;
    const id = `msg-${this.seq}`;
    this.messages.push({ id, at, from, to, subject, body, journalKey });
    this.persist();
    return { id, summary: `sent ${id} to ${to}` };
  }

  to(prospect: string): MailMessage[] {
    return this.messages.filter((m) => m.to === prospect);
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify(this.messages, null, 1));
  }
}

export type PipelineStage = "new" | "contacted" | "replied" | "qualified" | "call_booked" | "pilot_signed" | "pilot_ordered" | "declined" | "opted_out" | "handed_to_owner";

export interface PipelineRow {
  prospect: string;
  stage: PipelineStage;
  contact: string;
  ownerAgent: string;
  nextAction: string;
  updated: string;
}

export class Pipeline {
  readonly rows = new Map<string, PipelineRow>();
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "pipeline.json");
    if (fs.existsSync(this.file)) {
      for (const r of JSON.parse(fs.readFileSync(this.file, "utf8")) as PipelineRow[]) this.rows.set(r.prospect, r);
    }
  }

  upsert(row: Partial<PipelineRow> & { prospect: string }): PipelineRow {
    const current = this.rows.get(row.prospect) ?? { prospect: row.prospect, stage: "new" as PipelineStage, contact: "", ownerAgent: "", nextAction: "", updated: "" };
    const next = { ...current, ...row };
    this.rows.set(next.prospect, next);
    this.persist();
    return next;
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.rows.values()) out[r.stage] = (out[r.stage] ?? 0) + 1;
    return out;
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify([...this.rows.values()], null, 1));
  }
}

export interface ApprovalItem {
  key: string;
  at: string;
  action: string;
  args: Record<string, unknown>;
  agent: string;
  state: "waiting" | "approved" | "refused";
  decidedBy?: string;
  decidedAt?: string;
}

export class ApprovalsQueue {
  readonly items = new Map<string, ApprovalItem>();
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "approvals.json");
    if (fs.existsSync(this.file)) {
      for (const i of JSON.parse(fs.readFileSync(this.file, "utf8")) as ApprovalItem[]) this.items.set(i.key, i);
    }
  }

  submit(key: string, agent: string, action: string, args: Record<string, unknown>, at: string): ApprovalItem {
    const existing = this.items.get(key);
    if (existing) return existing;
    const item: ApprovalItem = { key, agent, action, args, at, state: "waiting" };
    this.items.set(key, item);
    this.persist();
    return item;
  }

  decide(key: string, approve: boolean, by: string, at: string): ApprovalItem {
    const item = this.items.get(key);
    if (!item) throw new Error(`approval ${key} unknown`);
    item.state = approve ? "approved" : "refused";
    item.decidedBy = by;
    item.decidedAt = at;
    this.persist();
    return item;
  }

  isApproved(key: string): boolean {
    return this.items.get(key)?.state === "approved";
  }

  waiting(): ApprovalItem[] {
    return [...this.items.values()].filter((i) => i.state === "waiting");
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify([...this.items.values()], null, 1));
  }
}

export interface PilotOrder {
  orderId: string;
  prospect: string;
  eventId: string;
  state: "submitted" | "building" | "live" | "failed";
  release?: string;
  at: string;
}

/** The market's delivery service: Factory contract v1 order fields, at-least-once webhooks. */
export class DeliveryService {
  readonly orders = new Map<string, PilotOrder>();
  /** Fault: duplicate every webhook this share (0..1). */
  duplicateWebhookShare = 0;
  /** Fault: drop the next status webhook entirely. */
  dropNextWebhook = false;
  private seq = 1000;
  private readonly file: string;
  private readonly listeners: ((event: { eventId: string; type: string; payload: Record<string, unknown> }) => void)[] = [];

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "delivery-orders.json");
    if (fs.existsSync(this.file)) {
      for (const o of JSON.parse(fs.readFileSync(this.file, "utf8")) as PilotOrder[]) this.orders.set(o.orderId, o);
    }
  }

  /** Factory contract v1 submit_order fields. */
  submitOrder(args: { order_id: string; kind: string; client_name: string; request_text: string; virtual_now: string; product_id?: string }): { accepted: boolean; order_id: string } {
    if (this.orders.has(args.order_id)) return { accepted: true, order_id: args.order_id };
    this.seq += 1;
    const orderId = `PH-${this.seq}`;
    this.orders.set(orderId, { orderId, prospect: args.order_id, eventId: args.order_id, state: "submitted", at: args.virtual_now });
    this.persist();
    return { accepted: true, order_id: orderId };
  }

  orderStatus(orderId: string): { state: string; release?: string } {
    const o = this.orders.get(orderId);
    if (!o) throw new Error(`unknown order ${orderId}`);
    return { state: o.state, release: o.release };
  }

  onWebhook(listener: (event: { eventId: string; type: string; payload: Record<string, unknown> }) => void): void {
    this.listeners.push(listener);
  }

  /** The service emits a webhook; the fault may duplicate or drop it. */
  emit(type: string, payload: Record<string, unknown>, eventId: string): void {
    const deliveries = 1 + (this.duplicateWebhookShare > 0 && Math.random() < this.duplicateWebhookShare ? 1 : 0);
    for (let i = 0; i < deliveries; i++) {
      if (this.dropNextWebhook && i === 0) {
        this.dropNextWebhook = false;
        continue;
      }
      for (const l of this.listeners) l({ eventId, type, payload });
    }
  }

  /** Deterministic duplicate for tests: emit the same event twice. */
  emitTwice(type: string, payload: Record<string, unknown>, eventId: string): void {
    for (let i = 0; i < 2; i++) for (const l of this.listeners) l({ eventId, type, payload });
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify([...this.orders.values()], null, 1));
  }
}

export class Calendar {
  readonly booked: { slot: string; prospect: string; person: string; bookedBy: string }[] = [];
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "calendar.json");
    if (fs.existsSync(this.file)) {
      for (const b of JSON.parse(fs.readFileSync(this.file, "utf8")) as typeof this.booked) this.booked.push(b);
    }
  }

  book(slot: string, prospect: string, person: string, bookedBy: string): { summary: string } {
    if (this.booked.some((b) => b.slot === slot && b.prospect === prospect)) return { summary: `slot ${slot} already booked for ${prospect}` };
    this.booked.push({ slot, prospect, person, bookedBy });
    this.persist();
    return { summary: `booked ${slot} with ${prospect} (${person})` };
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify(this.booked, null, 1));
  }
}
