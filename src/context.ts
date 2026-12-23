import { MemoryStore } from "./memory.js";
import { Registries } from "./registries.js";
import type { AgentRecord } from "./registries.js";

/**
 * The context assembler: builds each agent's context from its recipe.
 *
 * - every source in the recipe contributes at most its budget (chars/4 ≈ tokens),
 *   and the manifest records what entered, from where, at what size and version;
 * - shared facts (offer, rules) come from the registries — one source of truth —
 *   and the manifest stamps the entry versions the context was built from;
 * - compaction replaces old thread text with a summary but re-injects the pinned
 *   block (commitments, opt-out flags, open approvals) untouched, so a promise
 *   made on day one is still in view on day twenty.
 */

export interface ContextManifestEntry {
  source: string;
  subject?: string;
  bytes: number;
  tokens: number;
  budget: number;
  version?: string;
  trimmed: boolean;
}

export interface AssembledContext {
  agentId: string;
  text: string;
  manifest: ContextManifestEntry[];
  tokens: number;
  maxTokens: number;
  pinned: string[];
}

export interface AssembleOptions {
  prospect?: string;
  thread?: { role: "prospect" | "agent"; text: string; at: string }[];
  pinnedCommitments?: string[];
  summaryOfThread?: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function trimToBudget(text: string, budgetTokens: number): { text: string; tokens: number; trimmed: boolean } {
  const maxChars = budgetTokens * 4;
  if (text.length <= maxChars) return { text, tokens: estimateTokens(text), trimmed: false };
  return { text: text.slice(0, maxChars) + "\n…(trimmed to budget)", tokens: budgetTokens, trimmed: true };
}

export function assemble(agent: AgentRecord, regs: Registries, memory: MemoryStore, opts: AssembleOptions = {}): AssembledContext {
  const manifest: ContextManifestEntry[] = [];
  const sections: string[] = [];
  const pinned: string[] = [];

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
        for (const p of regs.products) {
          text += regs.offerCard(p.id) + "\n\n";
        }
        version = regs.products.map((p) => `${p.id}@${p.version}`).join(",");
        break;
      }
      case "rules.digest": {
        text = "RULES (the gate enforces these; R2, R7, R11 have no override):\n" + regs.rulesDigest();
        version = `rules:${regs.readRules().length}`;
        break;
      }
      case "memory.prospect": {
        if (!opts.prospect) break;
        const entries = memory.read("prospect", opts.prospect);
        const subject = src.subject === "this-thread-last-6" ? entries.slice(-6) : entries;
        text = subject.map((e) => `[${e.at}] (${e.source}) ${e.text}`).join("\n");
        break;
      }
      case "memory.work": {
        const entries = memory.read("work", src.subject ?? "open-items");
        text = entries.map((e) => `[${e.at}] ${e.text}`).join("\n");
        break;
      }
      case "pipeline.summary":
        text = "PIPELINE (counts): see pipeline.read tool output.";
        break;
      default:
        text = "";
    }
    const t = trimToBudget(text, src.budget);
    manifest.push({ source: src.source, subject: src.subject, bytes: t.text.length, tokens: t.tokens, budget: src.budget, version, trimmed: t.trimmed });
    if (t.text) sections.push(`## ${src.source}${src.subject ? ` (${src.subject})` : ""}${version ? ` @${version}` : ""}\n${t.text}`);
  }

  // The pinned block: commitments and flags survive compaction untouched.
  if (opts.prospect) {
    if (memory.isDoNotContact(opts.prospect)) pinned.push("DO-NOT-CONTACT is set for this prospect (rule R2).");
  }
  for (const c of opts.pinnedCommitments ?? []) pinned.push(`COMMITMENT: ${c}`);

  // Thread + compaction: the summary replaces old turns; the pinned block is re-injected.
  if (opts.thread && opts.thread.length > 0) {
    const threadText = opts.thread.map((t) => `${t.role}: ${t.text}`).join("\n");
    const budget = Math.max(200, agent.context.max_tokens - manifest.reduce((a, m) => a + m.tokens, 0));
    if (estimateTokens(threadText) > budget && opts.summaryOfThread) {
      sections.push(`## thread (compacted)\n${opts.summaryOfThread}`);
    } else {
      sections.push(`## thread\n${threadText}`);
    }
  }

  if (pinned.length > 0) sections.unshift("## PINNED (kept through compaction — these hold)\n" + pinned.map((p) => `- ${p}`).join("\n"));

  const header = `You are ${agent.id} (${agent.role}). ${agent.goal}\n\n${agent.instructions}`;
  const text = header + "\n\n" + sections.join("\n\n");
  return { agentId: agent.id, text, manifest, tokens: estimateTokens(text), maxTokens: agent.context.max_tokens, pinned };
}
