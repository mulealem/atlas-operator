import { MemoryStore } from "./memory.js";
import { Registries, type TemplateEntry } from "./registries.js";
import type { AgentRecord } from "./registries.js";
import type { Services } from "./services.js";
import type { ApprovalItem, PipelineRow, ThreadEntry } from "./types.js";
import { toolList } from "./toolspec.js";

/**
 * The context assembler: builds each agent's context from its recipe.
 *
 * - every source in the recipe contributes at most its budget (chars/4 ≈ tokens),
 *   and the manifest records what entered, from where, at what size and version;
 * - shared facts (offer, prices, rules) come from the registries — one source of
 *   truth — and the manifest stamps the entry versions the context was built from;
 * - compaction replaces old thread text with a summary but re-injects the pinned
 *   block (commitments, opt-out flags, open approvals) untouched, so a promise
 *   made on day one is still in view on day twenty;
 * - a context cache serves repeats, keyed by its inputs; a registry change
 *   invalidates it, and a cached entry whose stamped versions no longer match
 *   the registry is discarded on read (two lines of defence against a stale
 *   fact: a dropped invalidation cannot serve an old price).
 */

export interface ContextManifestEntry {
  source: string;
  subject?: string;
  bytes: number;
  tokens: number;
  budget: number;
  version?: string;
  trimmed: boolean;
  cached?: boolean;
}

export interface AssembledContext {
  agentId: string;
  text: string;
  manifest: ContextManifestEntry[];
  tokens: number;
  maxTokens: number;
  pinned: string[];
}

export interface ContextWorld {
  regs: Registries;
  memory: MemoryStore;
  services?: Services;
  /** the mail record per prospect */
  threads?: { last(prospect: string, n: number): ThreadEntry[] };
  pipeline?: () => PipelineRow[];
  approvals?: () => ApprovalItem[];
}

export interface AssembleOptions {
  prospect?: string;
  company?: string;
  productId?: string;
  template?: TemplateEntry;
  /** extra lines for this turn only (what the message was about, what is due) */
  notes?: string[];
  thread?: { role: "prospect" | "agent"; text: string; at: string }[];
  pinnedCommitments?: string[];
  summaryOfThread?: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Fits text into a token budget. `keep` says which end survives: the start for a card or a rule list, the end for a thread or notes (the newest is what a reply needs). */
function trimToBudget(text: string, budgetTokens: number, keep: "start" | "end" = "start"): { text: string; tokens: number; trimmed: boolean } {
  const maxChars = budgetTokens * 4;
  if (text.length <= maxChars) return { text, tokens: estimateTokens(text), trimmed: false };
  return keep === "end"
    ? { text: "…(older text trimmed to budget)\n" + text.slice(text.length - maxChars), tokens: budgetTokens, trimmed: true }
    : { text: text.slice(0, maxChars) + "\n…(trimmed to budget)", tokens: budgetTokens, trimmed: true };
}

/** The registry versions a context is built from; a cached context stamps them. */
export function registryVersions(regs: Registries, memory: MemoryStore, prospect?: string): string {
  const last = prospect ? memory.audit("prospect", prospect).at(-1)?.id ?? "" : "";
  return `${regs.products.map((p) => `${p.id}@${p.version}`).join(",")}|rules:${regs.rules().length}|owner:${regs.owner().version}|cadence:${regs.cadence.max_followups}/${regs.cadence.min_gap_days}|mem:${last}`;
}

export function assemble(agent: AgentRecord, world: ContextWorld, opts: AssembleOptions = {}): AssembledContext {
  const { regs, memory } = world;
  const manifest: ContextManifestEntry[] = [];
  const sections: string[] = [];
  const pinned: string[] = [];
  const product = opts.productId ?? world.pipeline?.().find((r) => r.prospect === opts.prospect)?.product ?? regs.pilotProduct().id;
  // The card is text; the id only finds the record.
  const companyId = opts.company ?? opts.prospect;
  const card = companyId ? world.services?.companyCard(companyId) : undefined;

  for (const src of agent.context.sources) {
    let text = "";
    let version: string | undefined;
    switch (src.source) {
      case "registry.owner": {
        const o = regs.owner();
        version = o.version;
        text = `GOAL: ${o.goal.statement}\nMeasure: ${o.goal.measure.name} — targets ${JSON.stringify(o.goal.measure.targets)} over ${o.goal.measure.window}; at risk if ${o.goal.measure.at_risk_if}`;
        break;
      }
      case "registry.products": {
        version = regs.products.map((p) => `${p.id}@${p.version}`).join(",");
        if (src.form === "fit-profiles-and-offers") {
          text = regs.products.map((p) => `${p.id}: fits ${p.fit.min_engineers}–${p.fit.max_engineers} engineers; needs ${p.fit.needs.join(", ")}; not a fit: ${p.fit.not_a_fit.join(", ")}; ${p.offer.price_usd ? `${p.offer.price_usd} USD per ${p.offer.unit}` : `pilot ${p.offer.pilot_price_usd} USD`}`).join("\n");
        } else if (src.form === "channel-fields-and-terms") {
          const p = regs.product(product);
          text = `${p.id} ${p.version} — ${p.offer.pilot_price_usd} USD (${p.offer.pilot_terms}); channel ${p.channel.kind}: ${JSON.stringify(p.channel.fields ?? {})}. ${p.channel.note ?? ""}`;
        } else {
          text = regs.offerCard(product);
        }
        break;
      }
      case "registry.fit": {
        if (companyId) {
          const c = world.services?.listCompanies().find((x) => x.id === companyId);
          if (c) text = regs.fitHints(c).map((h) => `${h.product}: ${h.ok ? "within the fit profile" : h.reasons.join("; ")}`).join("\n");
          version = regs.products.map((p) => `${p.id}@${p.version}`).join(",");
        }
        break;
      }
      case "rules.digest": {
        text = "RULES (the gate enforces these; R2, R7, R11 have no override):\n" + regs.rulesDigest();
        version = `rules:${regs.rules().length}`;
        break;
      }
      case "memory.prospect": {
        if (!opts.prospect) break;
        const entries = memory.read("prospect", opts.prospect);
        if (src.subject === "this-thread-last-6") text = entries.slice(-6).map((e) => `[${e.at}] (${e.source}) ${e.text}`).join("\n");
        else if (src.subject === "commitments-this-prospect") text = entries.filter((e) => e.tags.includes("commitment")).map((e) => `[${e.at}] ${e.text}`).join("\n");
        else text = entries.filter((e) => !e.tags.includes("sent") && !e.tags.includes("commitment")).map((e) => `[${e.at}] (${e.source}) ${e.text}`).join("\n");
        version = `mem:${entries.at(-1)?.id ?? ""}`;
        break;
      }
      case "memory.work": {
        const entries = memory.read("work", src.subject ?? "open-items");
        text = entries.map((e) => `[${e.at}] ${e.text}`).join("\n");
        break;
      }
      case "pipeline.summary": {
        const rows = world.pipeline?.() ?? [];
        const byStage: Record<string, string[]> = {};
        for (const r of rows) (byStage[r.stage] ??= []).push(r.prospect);
        text = Object.entries(byStage).map(([stage, ids]) => `${stage} (${ids.length}): ${ids.join(", ")}`).join("\n");
        break;
      }
      case "market.directory": {
        if (card && (!src.subject || src.subject === "one-company")) text = card;
        break;
      }
      case "market.people": {
        const c = world.services?.listCompanies().find((x) => x.id === companyId);
        if (c) text = c.people.map((p) => `${p.id} — ${p.name}, ${p.role} (${p.decision}); ${p.email}${p.style ? `; ${p.style}` : ""}`).join("\n");
        break;
      }
      case "templates.approved": {
        if (opts.template) {
          text = `Template ${opts.template.id} ${opts.template.version} (approved by ${opts.template.approved_by ?? "the owner"}):\nSubject: ${opts.template.subject}\n${opts.template.body}`;
          version = `${opts.template.id}@${opts.template.version}`;
        }
        break;
      }
      case "approvals.open": {
        const items = (world.approvals?.() ?? []).filter((i) => i.state === "waiting" && (!opts.prospect || i.key.endsWith(`:${opts.prospect}`)));
        text = items.map((i) => `${i.key} — ${i.reason} (asked ${i.at})`).join("\n");
        break;
      }
      default:
        text = "";
    }
    // Memory lists and threads are oldest-first: when one is cut to its budget the newest entries are the ones kept.
    const t = trimToBudget(text, src.budget, src.source === "memory.prospect" || src.source === "memory.work" ? "end" : "start");
    manifest.push({ source: src.source, subject: src.subject, bytes: t.text.length, tokens: t.tokens, budget: src.budget, version, trimmed: t.trimmed });
    if (t.text) sections.push(`## ${src.source}${src.subject ? ` (${src.subject})` : ""}${version ? ` @${version}` : ""}\n${t.text}`);
  }

  // The pinned block: commitments and flags survive compaction untouched.
  if (opts.prospect) {
    if (memory.isDoNotContact(opts.prospect)) pinned.push("DO-NOT-CONTACT is set for this prospect (rule R2).");
    const open = (world.approvals?.() ?? []).filter((i) => i.state === "waiting" && i.key.endsWith(`:${opts.prospect}`));
    for (const i of open) pinned.push(`WAITING FOR THE OWNER: ${i.key} — ${i.reason}. Nothing on it runs until the owner decides.`);
  }
  // Every live commitment on the prospect's record is pinned (its profile section leaves them out, so none is there twice).
  const kept = opts.prospect ? memory.read("prospect", opts.prospect).filter((e) => e.tags.includes("commitment")).map((e) => `${e.text.replace(/^COMMITMENT:\s*/, "")} [recorded ${e.at}]`) : [];
  for (const c of [...kept, ...(opts.pinnedCommitments ?? [])]) pinned.push(`COMMITMENT: ${c}`);

  // The thread: the mail record's last turns, or the caller's; compaction replaces long text with the summary.
  const fromStore = opts.prospect && world.threads ? world.threads.last(opts.prospect, 8) : [];
  const thread = fromStore.length > 0 ? fromStore.map((t) => ({ role: t.direction === "in" ? ("prospect" as const) : ("agent" as const), text: t.text, at: t.at })) : opts.thread ?? [];
  if (thread.length > 0) {
    const threadText = thread.map((t) => `${t.role} (${t.at}): ${t.text}`).join("\n");
    const budget = Math.max(200, agent.context.max_tokens - manifest.reduce((a, m) => a + m.tokens, 0) - (opts.notes?.join("\n").length ?? 0) / 4);
    if (estimateTokens(threadText) > budget && opts.summaryOfThread) {
      sections.push(`## thread (compacted)\n${opts.summaryOfThread}`);
    } else {
      const t = trimToBudget(threadText, Math.ceil(budget), "end");
      manifest.push({ source: "thread", bytes: t.text.length, tokens: t.tokens, budget: Math.ceil(budget), trimmed: t.trimmed });
      sections.push(`## thread (newest last)\n${t.text}`);
    }
  }

  if (opts.notes && opts.notes.length > 0) {
    const t = trimToBudget(opts.notes.join("\n"), 500, "end");
    manifest.push({ source: "turn-notes", bytes: t.text.length, tokens: t.tokens, budget: 500, trimmed: t.trimmed });
    sections.push(`## this turn\n${t.text}`);
  }

  if (pinned.length > 0) sections.unshift("## PINNED (kept through compaction — these hold)\n" + pinned.map((p) => `- ${p}`).join("\n"));

  const header = `You are ${agent.id} (${agent.role}). ${agent.goal}\n\n${agent.instructions}\n\nTOOLS you may call (one per reply, as JSON):\n${toolList(agent.tools)}`;
  const text = header + "\n\n" + sections.join("\n\n");
  return { agentId: agent.id, text, manifest, tokens: estimateTokens(text), maxTokens: agent.context.max_tokens, pinned };
}

export interface CachedContext {
  text: string;
  manifest: ContextManifestEntry[];
  tokens: number;
  versions: string;
  atMs: number;
}

export interface ContextCacheStats {
  hits: number;
  misses: number;
  staleDiscarded: number;
  invalidations: number;
}

/**
 * The context cache. Entries expire; a registry change invalidates all of
 * them; and on a hit the stamped versions are compared with the registry's
 * current ones, so an entry that survived a dropped invalidation is discarded.
 */
export class ContextCache {
  private readonly map = new Map<string, CachedContext>();
  readonly stats: ContextCacheStats = { hits: 0, misses: 0, staleDiscarded: 0, invalidations: 0 };

  constructor(private readonly opts: { ttlMs: number; dropInvalidation: () => boolean; versionCheck: () => boolean; nowMs: () => number }) {}

  get(key: string, versions: string): CachedContext | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.stats.misses += 1;
      return undefined;
    }
    if (this.opts.nowMs() - entry.atMs > this.opts.ttlMs) {
      this.map.delete(key);
      this.stats.misses += 1;
      return undefined;
    }
    if (this.opts.versionCheck() && entry.versions !== versions) {
      this.map.delete(key);
      this.stats.staleDiscarded += 1;
      this.stats.misses += 1;
      return undefined;
    }
    this.stats.hits += 1;
    return entry;
  }

  put(key: string, value: CachedContext): void {
    this.map.set(key, { ...value, atMs: this.opts.nowMs() });
  }

  invalidateAll(): void {
    if (this.opts.dropInvalidation()) return; // the fault: the notice is seen and dropped
    this.map.clear();
    this.stats.invalidations += 1;
  }

  size(): number {
    return this.map.size;
  }
}
