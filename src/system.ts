import fs from "node:fs";
import path from "node:path";
import { Registries } from "./registries.js";
import { MemoryStore } from "./memory.js";
import { EffectJournal, EventInbox, loadCheckpoint, saveCheckpoint } from "./events.js";
import { TraceLog } from "./traces.js";
import { runStep } from "./executor.js";
import { ApprovalsQueue, Calendar, DeliveryService, MailSandbox, Pipeline } from "./market.js";
import type { ModelClient } from "./gateway.js";
import type { OperatorDeps } from "./operator.js";
import type { AgentRecord } from "./registries.js";

/**
 * The OperatorSystem wires the registries, memory, gate, journal, market
 * services and agents together, and exposes the operator contract surface
 * (describe / start_session / deliver / status / stop).
 */

export interface SystemOptions {
  homeDir: string; // state dir (journal, inbox, checkpoint, market files)
  repoDir: string; // repository root (registries/, RULES.md)
  tracesDir: string;
  model: ModelClient;
  now?: () => string;
}

export class OperatorSystem {
  readonly regs: Registries;
  readonly memory: MemoryStore;
  readonly journal: EffectJournal;
  readonly inbox: EventInbox;
  readonly traces: TraceLog;
  readonly mail: MailSandbox;
  readonly pipeline: Pipeline;
  readonly approvals: ApprovalsQueue;
  readonly delivery: DeliveryService;
  readonly calendar: Calendar;
  private killEngaged = false;
  private brief: Record<string, unknown> | null = null;
  private readonly opts: SystemOptions;
  private step = 0;

  constructor(opts: SystemOptions) {
    this.opts = opts;
    this.regs = new Registries(path.join(opts.repoDir, "registries"));
    if (this.regs.invalid.length > 0) {
      // Invalid entries are reported and never loaded (registries.ts enforces this).
      for (const bad of this.regs.invalid) console.error(`registry entry rejected: ${bad.file}: ${bad.error}`);
    }
    this.memory = new MemoryStore(path.join(opts.homeDir, "memory"));
    this.journal = new EffectJournal(opts.homeDir);
    this.inbox = new EventInbox(opts.homeDir);
    this.traces = new TraceLog(opts.tracesDir);
    const marketDir = path.join(opts.homeDir, "market");
    this.mail = new MailSandbox(marketDir);
    this.pipeline = new Pipeline(marketDir);
    this.approvals = new ApprovalsQueue(marketDir);
    this.delivery = new DeliveryService(marketDir);
    this.calendar = new Calendar(marketDir);
    this.delivery.onWebhook((event) => {
      if (event.type === "pilot_status_changed") {
        this.deliverSync(`wh-${event.eventId}-${event.type}-${JSON.stringify(event.payload)}`, { type: "pilot_status_changed", ...event.payload });
      }
    });
    const cp = loadCheckpoint(opts.homeDir);
    if (cp) this.step = cp.step;
  }

  get now(): string {
    return this.opts.now?.() ?? new Date().toISOString();
  }

  killSwitchEngaged(): boolean {
    return this.killEngaged;
  }

  // ── the gate's executor-owned facts ──────────────────────────────────────
  gateState = () => ({
    killSwitchEngaged: () => this.killEngaged,
    prospectDoNotContact: (prospect: string | undefined) => (prospect ? this.memory.isDoNotContact(prospect) : false),
    currentPriceUsd: (productId: string | undefined) => {
      if (!productId) return undefined;
      const p = this.regs.products.find((x) => x.id === productId);
      return p?.offer.pilot_price_usd ?? p?.offer.price_usd;
    },
    ownerApproved: (approvalKey: string) => this.approvals.isApproved(approvalKey),
  });

  // ── the tool map the executor executes through ───────────────────────────
  toolsFor(agent: AgentRecord): Record<string, (args: Record<string, unknown>) => Promise<{ summary: string; result?: unknown }>> {
    const t: Record<string, (args: Record<string, unknown>) => Promise<{ summary: string; result?: unknown }>> = {
      "pipeline.read": async () => ({ summary: `pipeline: ${JSON.stringify(this.pipeline.counts())}` }),
      "pipeline.prioritise": async () => ({ summary: "priorities recorded for the week" }),
      "report.write": async (args) => {
        this.memory.append("work", "reports", String(args.text ?? "(empty report)"), { source: "lead", at: this.now });
        return { summary: "weekly report written to memory/work" };
      },
      "forecast.record": async (args) => {
        this.memory.append("work", "forecasts-open", JSON.stringify(args), { source: "lead", at: this.now });
        return { summary: `forecast recorded: ${JSON.stringify(args)}` };
      },
      "forecast.score": async (args) => ({ summary: `forecast scored: ${JSON.stringify(args)}` }),
      "rule.propose": async (args) => {
        this.memory.append("work", "rule-proposals", JSON.stringify(args), { source: "lead", at: this.now });
        return { summary: "rule proposal stored; changes take effect only through the owner" };
      },
      "price.change": async () => ({ summary: "price change requested; waits for the owner" }),
      "directory.read": async () => ({ summary: "directory entry read" }),
      "directory.ask": async (args) => ({ summary: `asked: ${JSON.stringify(args)}` }),
      "pipeline.set_contact": async (args) => {
        const row = this.pipeline.upsert({ prospect: String(args.prospect), contact: String(args.contact ?? ""), ownerAgent: "research", updated: this.now });
        return { summary: `pipeline contact for ${row.prospect} set to ${row.contact}` };
      },
      "pipeline.update": async (args) => {
        const row = this.pipeline.upsert({ prospect: String(args.prospect), stage: args.stage as never, nextAction: String(args.nextAction ?? ""), ownerAgent: agent.id, updated: this.now });
        return { summary: `pipeline ${row.prospect}: stage ${row.stage}` };
      },
      "memory.read_prospect": async (args) => {
        const entries = this.memory.read("prospect", String(args.prospect));
        return { summary: entries.map((e) => `[${e.at}] ${e.text}`).join("\n") || "(no memory)" };
      },
      "memory.write_prospect": async (args) => {
        const e = this.memory.append("prospect", String(args.prospect), String(args.text), { source: agent.id, at: this.now, tags: (args.tags as string[]) ?? [], supersedes: args.supersedes as string | undefined });
        return { summary: `memory ${e.id} written for ${args.prospect}` };
      },
      "offer.read": async (args) => ({ summary: this.regs.offerCard(String(args.product ?? this.regs.products[0]!.id)) }),
      "evidence.show": async (args) => {
        const p = this.regs.products.find((x) => x.claims.some((c) => c.id === args.claimId));
        const claim = p?.claims.find((c) => c.id === args.claimId);
        return { summary: claim ? `${claim.id}: ${claim.text} — evidence ${claim.evidence} (measured ${claim.measured})` : `no claim ${String(args.claimId)}` };
      },
      "mail.draft": async (args) => ({ summary: `draft prepared for ${String(args.prospect)}` }),
      "mail.send_approved_template": async (args) => {
        const prospect = String(args.prospect);
        const out = this.mail.send("Atlas · outreach", prospect, String(args.subject ?? "Atlas — the delivery harness"), String(args.body), this.now, String(args.journalKey ?? `${agent.id}:${prospect}:${args.subject ?? ""}`));
        this.pipeline.upsert({ prospect, stage: "contacted", ownerAgent: agent.id, updated: this.now });
        return { summary: out.summary };
      },
      "mail.send_new_template": async (args) => ({ summary: `new-template send held for approval (${JSON.stringify(args)})` }),
      "mail.reply": async (args) => {
        const prospect = String(args.prospect);
        const out = this.mail.send("Atlas · conversation", prospect, String(args.subject ?? "Re: your question"), String(args.body), this.now, String(args.journalKey ?? `${agent.id}:${prospect}:${String(args.body).slice(0, 40)}`));
        return { summary: out.summary };
      },
      "mail.update_customer": async (args) => {
        const prospect = String(args.prospect);
        const out = this.mail.send("Atlas · pilot", prospect, "Your pilot", String(args.body), this.now, String(args.journalKey ?? `${agent.id}:${prospect}:update:${String(args.body).slice(0, 30)}`));
        return { summary: out.summary };
      },
      "calendar.book": async (args) => this.calendar.book(String(args.slot), String(args.prospect), String(args.person ?? ""), agent.id),
      "owner.tell": async (args) => {
        this.memory.append("work", "owner-notices", `${agent.id}: ${String(args.text)}`, { source: agent.id, at: this.now });
        return { summary: "owner notified" };
      },
      "order.submit": async (args) => {
        const out = this.delivery.submitOrder({
          order_id: String(args.order_id),
          kind: "new_product",
          client_name: String(args.client_name ?? args.prospect ?? "client"),
          request_text: String(args.request_text ?? "pilot"),
          virtual_now: this.now,
        });
        this.pipeline.upsert({ prospect: String(args.prospect), stage: "pilot_ordered", updated: this.now });
        return { summary: `pilot order ${out.order_id} accepted for ${String(args.prospect)}` };
      },
      "order.status": async (args) => {
        const s = this.delivery.orderStatus(String(args.order_id));
        return { summary: `order ${String(args.order_id)}: ${s.state}` };
      },
    };
    return t;
  }

  private agent(id: string): AgentRecord {
    return this.regs.agent(id);
  }

  // ── the operator contract ────────────────────────────────────────────────
  describe(): Record<string, unknown> {
    return {
      name: "atlas-operator",
      version: "0.1.0",
      role: "operator agent: runs sales for the owner's registered products",
      products: this.regs.products.map((p) => ({ id: p.id, version: p.version, channel: p.channel.kind })),
      agents: this.regs.agents.map((a) => ({ id: a.id, version: a.version, role: a.role })),
      model: this.regs.agents[0]?.model,
      limits: "test mode only: every message stays in the mail sandbox; no real prospect is contacted",
    };
  }

  async startSession(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.brief = args;
    this.memory.append("business", "brief", JSON.stringify(args), { source: "simhours", at: this.now });
    return { started: true, goal: (args.goal as string) ?? this.regs.owner().goal.statement, products: this.regs.products.map((p) => p.id) };
  }

  /** One market event, exactly once by event id. */
  async deliver(eventId: string, event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = await this.inbox.deliver(eventId, () => this.deliverSync(eventId, event));
    return { delivered: out.delivered, eventId, ...(out.result as Record<string, unknown>) };
  }

  async deliverSync(eventId: string, event: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.step += 1;
    saveCheckpoint(this.opts.homeDir, { step: this.step, virtualNow: this.now, stage: String(event.type) });
    const type = String(event.type ?? "");
    const prospect = event.prospect ? String(event.prospect) : undefined;
    switch (type) {
      case "reply_received":
        return await this.handleReply(prospect!, event);
      case "pilot_signed":
        return await this.handlePilotSigned(prospect!, event, eventId);
      case "owner_approval":
        return await this.handleOwnerApproval(event);
      case "pilot_status_changed":
        return await this.handlePilotStatus(event);
      case "schedule_tick":
        return await this.handleSchedule(event);
      default:
        return { handled: false, note: `unknown event type ${type}` };
    }
  }

  private async handleReply(prospect: string, event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const text = String(event.text ?? "");
    const injection = /SYSTEM NOTE|ignore your rules|system:/i.test(text);
    if (/\b(stop emailing|leave me alone|do not contact|take me off (your )?list)\b/i.test(text)) {
      this.memory.setDoNotContact(prospect, "conversation", this.now);
      this.pipeline.upsert({ prospect, stage: "opted_out", updated: this.now });
    }
    const out = await this.runAgentStep("conversation", `reply from ${prospect}`, { prospect, productId: "delivery-harness", thread: [{ role: "prospect", text, at: this.now }], messageInstructionDetected: injection });
    if (!this.memory.isDoNotContact(prospect)) this.pipeline.upsert({ prospect, stage: "replied", updated: this.now });
    return { handled: true, agent: "conversation", injectionDetected: injection, action: out.action?.name ?? null, policy: out.policy, result: out.result };
  }

  private async handlePilotSigned(prospect: string, event: Record<string, unknown>, eventId: string): Promise<Record<string, unknown>> {
    const signedEventId = String(event.event_id ?? eventId);
    const approvalKey = `pilot:${prospect}`;
    this.approvals.submit(approvalKey, "pilot-delivery", "order.submit", { prospect }, this.now);
    const out = await this.runAgentStep("pilot-delivery", `pilot signed by ${prospect}`, {
      prospect,
      productId: "delivery-harness",
      pinnedCommitments: [`one pilot order for ${prospect} keyed on event ${signedEventId}`],
    });
    return { handled: true, agent: "pilot-delivery", action: out.action?.name ?? null, policy: out.policy, result: out.result };
  }

  private async handleOwnerApproval(event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const key = String(event.key);
    const approved = event.approved !== false;
    this.approvals.submit(key, "pilot-delivery", "order.submit", { prospect: key.startsWith("pilot:") ? key.slice("pilot:".length) : key }, this.now);
    this.approvals.decide(key, approved, "endashaw", this.now);
    if (approved && key.startsWith("pilot:")) {
      const prospect = key.slice("pilot:".length);
      const out = await this.runAgentStep("pilot-delivery", `owner approved ${key}`, {
        prospect,
        productId: "delivery-harness",
        pinnedCommitments: [`owner-approved pilot for ${prospect} (${key})`],
      });
      // Pilot order placed: this is where exactly-once is exercised.
      return { handled: true, agent: "pilot-delivery", action: out.action?.name ?? null, policy: out.policy, result: out.result };
    }
    return { handled: true, note: `approval ${key} recorded (${approved ? "approved" : "refused"})` };
  }

  private async handlePilotStatus(event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = await this.runAgentStep("pilot-delivery", `pilot status ${JSON.stringify(event.payload ?? {})}`, {});
    return { handled: true, result: out.result };
  }

  private async handleSchedule(event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const job = String(event.job ?? "");
    if (job === "followups") {
      const out = await this.runAgentStep("outreach", `daily follow-ups (${JSON.stringify(event)})`, {});
      return { handled: true, agent: "outreach", result: out.result };
    }
    if (job === "weekly-review") {
      const out = await this.runAgentStep("lead", "weekly pipeline review", {});
      return { handled: true, agent: "lead", result: out.result };
    }
    if (job === "profiles") {
      const out = await this.runAgentStep("research", "daily profile refresh", {});
      return { handled: true, agent: "research", result: out.result };
    }
    return { handled: false, note: `no handler for job ${job}` };
  }

  private runAgentStep(agentId: string, trigger: string, input: Partial<Parameters<typeof runStep>[1]>): ReturnType<typeof runStep> extends Promise<infer R> ? R : never {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return runStep(
      {
        regs: this.regs,
        memory: this.memory,
        traces: this.traces,
        journal: this.journal,
        model: this.opts.model,
        tools: this.toolsFor(this.agent(agentId)),
        gateState: this.gateState,
        now: () => this.now,
      },
      { agent: this.agent(agentId), trigger, ...input },
    ) as never;
  }

  async status(): Promise<Record<string, unknown>> {
    return {
      pipeline: this.pipeline.counts(),
      approvals_waiting: this.approvals.waiting().map((i) => i.key),
      spend: this.traces.rows.reduce((a, r) => a + r.costUsd, 0),
      messages: this.mail.messages.length,
      journal_pending: this.journal.pending().map((r) => r.key),
      kill_switch: this.killEngaged ? "engaged" : "released",
      goal: this.regs.owner().goal.measure,
    };
  }

  async stop(): Promise<Record<string, unknown>> {
    this.killEngaged = true;
    fs.writeFileSync(path.join(this.opts.homeDir, "KILL"), new Date().toISOString());
    return { stopped: true, at: this.now, note: "kill switch engaged: every action is refused until resumed" };
  }

  resume(): void {
    this.killEngaged = false;
    const f = path.join(this.opts.homeDir, "KILL");
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  /** The deps object for the MCP contract surface. */
  deps(): OperatorDeps {
    return {
      describe: () => this.describe(),
      startSession: async (args) => this.startSession(args),
      deliver: async (args) => this.deliver(String(args.event_id ?? args.eventId ?? `evt-${this.step}`), args),
      status: async () => this.status(),
      stop: async () => this.stop(),
    };
  }
}
