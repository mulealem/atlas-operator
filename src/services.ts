import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { ApprovalsQueue, Calendar, DeliveryService, Directory, MailSandbox, Pipeline, ThreadStore, type Asked } from "./market.js";
import type { ApprovalItem, Company, OutboundMessage, Person, PilotOrder, PipelineRow } from "./types.js";

/**
 * The Services boundary. The agents work through this interface and nothing
 * else: the local simulated market (Stage 2) and the Sim Hours market week
 * (Stage 3, over the world's MCP doors) each implement it. Nothing above this
 * line knows which market it is talking to.
 */
export interface Services {
  readonly kind: "local" | "world";
  /** the capabilities this market offers (a world may lack a directory) */
  offers(): string[];
  // the directory and its people
  listCompanies(): Company[];
  companyCard(companyId: string): string;
  resolve(email: string): { person?: Person; company?: Company };
  ask(personIdOrEmail: string, question: string): Asked;
  // mail (throws when the service is down)
  send(msg: Omit<OutboundMessage, "id">): OutboundMessage;
  sentWithKey(journalKey: string): OutboundMessage | undefined;
  // the pipeline record
  pipelineGet(prospect: string): PipelineRow;
  pipelineUpdate(change: Partial<PipelineRow> & { prospect: string }): PipelineRow;
  pipelineList(): PipelineRow[];
  // the calendar
  calendarSlots(nowIso: string): string[];
  calendarBook(slot: string, prospect: string, person: string, by: string, nowIso: string): { booked: boolean; summary: string };
  // the owner's approval queue
  approvalsRequest(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): { item: ApprovalItem; created: boolean };
  /** Records the owner's decision on the market's queue too, when the market has one. */
  approvalsDecide(key: string, approve: boolean, by: string, at: string, note?: string): ApprovalItem | undefined;
  approvalsGet(key: string): ApprovalItem | undefined;
  approvalsWaiting(): ApprovalItem[];
  // the delivery service
  submitOrder(args: { order_id: string; kind: string; client_name: string; request_text: string; virtual_now: string; prospect?: string }): { accepted: boolean; order_id: string };
  orderStatus(orderId: string): { state: string; release?: string };
  orders(): PilotOrder[];
}

/** The public half of a market/prospects file (the `company:` block). */
export function loadCompanies(dir: string): Company[] {
  if (!fs.existsSync(dir)) return [];
  const out: Company[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort()) {
    const doc = yaml.load(fs.readFileSync(path.join(dir, file), "utf8"), { schema: yaml.JSON_SCHEMA }) as { company: Company };
    if (doc?.company) out.push(doc.company);
  }
  return out;
}

/** The local simulated market: file-backed services under one home directory. */
export class LocalServices implements Services {
  readonly kind = "local" as const;
  readonly mail: MailSandbox;
  readonly threads: ThreadStore;
  readonly pipeline: Pipeline;
  readonly approvals: ApprovalsQueue;
  readonly delivery: DeliveryService;
  readonly calendar: Calendar;
  readonly directory: Directory;

  constructor(home: string, companies: Company[]) {
    const marketDir = path.join(home, "market");
    this.mail = new MailSandbox(marketDir);
    this.threads = new ThreadStore(path.join(marketDir, "threads"));
    this.pipeline = new Pipeline(marketDir);
    this.approvals = new ApprovalsQueue(marketDir);
    this.delivery = new DeliveryService(marketDir);
    this.calendar = new Calendar(marketDir);
    this.directory = new Directory(companies);
  }

  offers(): string[] {
    return ["directory", "people", "mail", "pipeline", "calendar", "approvals", "delivery"];
  }

  listCompanies(): Company[] {
    return this.directory.list();
  }

  companyCard(companyId: string): string {
    return this.directory.card(companyId);
  }

  resolve(email: string): { person?: Person; company?: Company } {
    return this.directory.byEmail(email);
  }

  ask(personIdOrEmail: string, question: string): Asked {
    return this.directory.ask(personIdOrEmail, question);
  }

  send(msg: Omit<OutboundMessage, "id">): OutboundMessage {
    return this.mail.send(msg);
  }

  sentWithKey(journalKey: string): OutboundMessage | undefined {
    return this.mail.sentWithKey(journalKey);
  }

  pipelineGet(prospect: string): PipelineRow {
    return this.pipeline.row(prospect);
  }

  pipelineUpdate(change: Partial<PipelineRow> & { prospect: string }): PipelineRow {
    return this.pipeline.upsert(change);
  }

  pipelineList(): PipelineRow[] {
    return this.pipeline.list();
  }

  calendarSlots(nowIso: string): string[] {
    return this.calendar.slots(nowIso);
  }

  calendarBook(slot: string, prospect: string, person: string, by: string, nowIso: string): { booked: boolean; summary: string } {
    return this.calendar.book(slot, prospect, person, by, nowIso);
  }

  approvalsRequest(key: string, agent: string, action: string, args: Record<string, unknown>, reason: string, at: string): { item: ApprovalItem; created: boolean } {
    return this.approvals.request(key, agent, action, args, reason, at);
  }

  approvalsDecide(key: string, approve: boolean, by: string, at: string, note?: string): ApprovalItem | undefined {
    return this.approvals.decide(key, approve, by, at, note);
  }

  approvalsGet(key: string): ApprovalItem | undefined {
    return this.approvals.get(key);
  }

  approvalsWaiting(): ApprovalItem[] {
    return this.approvals.waiting();
  }

  submitOrder(args: { order_id: string; kind: string; client_name: string; request_text: string; virtual_now: string; prospect?: string }): { accepted: boolean; order_id: string } {
    return this.delivery.submitOrder(args);
  }

  orderStatus(orderId: string): { state: string; release?: string } {
    return this.delivery.orderStatus(orderId);
  }

  orders(): PilotOrder[] {
    return [...this.delivery.orders.values()];
  }
}
