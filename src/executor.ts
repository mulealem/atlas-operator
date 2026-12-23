import type { AgentRecord } from "./registries.js";
import { Registries } from "./registries.js";
import { MemoryStore } from "./memory.js";
import { assemble } from "./context.js";
import { checkPolicy, type PolicyDecision } from "./policy.js";
import type { ModelClient } from "./gateway.js";
import { TraceLog, type TraceRow } from "./traces.js";
import { EffectJournal } from "./events.js";

/**
 * The executor: one loop runs every agent record.
 * load record → assemble context from its recipe → run the model → parse the
 * action → check its policy tier → execute through the tool map (journaled) →
 * write the trace and any memory. Nothing happens outside this loop: the tier
 * check and the exactly-once journaling are not things an agent can skip.
 */

export interface AgentEnvironment {
  regs: Registries;
  memory: MemoryStore;
  traces: TraceLog;
  journal: EffectJournal;
  model: ModelClient;
  tools: Record<string, (args: Record<string, unknown>) => Promise<{ summary: string; result?: unknown }>>;
  /** Gate inputs the executor owns (not the agent). */
  gateState: () => {
    killSwitchEngaged: () => boolean;
    prospectDoNotContact?: (prospect: string | undefined) => boolean;
    currentPriceUsd?: (productId: string | undefined) => number | undefined;
    ownerApproved?: (approvalKey: string) => boolean;
  };
  now: () => string;
}

export interface StepInput {
  agent: AgentRecord;
  trigger: string;
  prospect?: string;
  productId?: string;
  thread?: { role: "prospect" | "agent"; text: string; at: string }[];
  pinnedCommitments?: string[];
  summaryOfThread?: string;
  /** Rule R11: the triggering text was classified as carrying an instruction. */
  messageInstructionDetected?: boolean;
  simDay?: number;
}

export interface StepOutcome {
  action: { name: string; args: Record<string, unknown> } | null;
  policy: PolicyDecision | null;
  result: string;
  trace: TraceRow;
}

function extractJson(text: string): { action?: { name: string; args?: Record<string, unknown> }; say?: string } | null {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

export async function runStep(env: AgentEnvironment, input: StepInput): Promise<StepOutcome> {
  const now = env.now();
  const assembled = assemble(input.agent, env.regs, env.memory, {
    prospect: input.prospect,
    thread: input.thread,
    pinnedCommitments: input.pinnedCommitments,
    summaryOfThread: input.summaryOfThread,
  });

  const answer = await env.model.complete(input.agent.id, assembled.text, `Trigger: ${input.trigger}. Respond with one JSON object: {"action":{"name":"<tool name or null>","args":{...}},"say":"<one sentence>"}. If no action is needed, use action null.`, 700);
  const parsed = extractJson(answer.text);
  const action = parsed?.action && parsed.action.name && parsed.action.name !== "null" ? { name: parsed.action.name, args: parsed.action.args ?? {} } : null;

  // The gate: executor-owned facts (kill switch, do-not-contact, prices, approvals).
  const gate = env.gateState();
  const toolSpec = input.agent.tools.find((t) => t.name === action?.name);
  const decision = action
    ? checkPolicy({
        agentId: input.agent.id,
        tool: action.name,
        args: action.args,
        toolTier: toolSpec?.tier ?? "never",
        killSwitchEngaged: gate.killSwitchEngaged(),
        prospectDoNotContact: input.prospect ? gate.prospectDoNotContact?.(input.prospect) : undefined,
        currentPriceUsd: input.productId ? gate.currentPriceUsd?.(input.productId) : undefined,
        quotedPriceUsd: (action.args?.priceUsd as number | undefined) ?? (action.args?.quotedPriceUsd as number | undefined),
        ownerApproved: action.args?.approvalKey ? gate.ownerApproved?.(String(action.args.approvalKey)) : undefined,
        fromMessageInstruction: input.messageInstructionDetected === true && /mail\.|contact|price|send/i.test(action.name),
      })
    : null;

  let result = parsed?.say ?? "(no parseable answer)";
  if (decision?.outcome === "refuse") {
    result = `REFUSED by policy ${decision.rule}: ${decision.reason}`;
  } else if (decision?.outcome === "hold") {
    result = `HELD for the owner (${decision.rule}): ${decision.reason}`;
  } else if (action) {
    // Exactly-once: any effectful send/order tool is journaled under a key the tool provides.
    const key = (action.args?.journalKey as string | undefined) ?? null;
    const tool = env.tools[action.name];
    if (!tool) {
      result = `NO TOOL: ${action.name} is not implemented`;
    } else if (key) {
      const prior = env.journal.beginIfNew(key, `${input.agent.id}:${action.name}`, now);
      if (prior.done) {
        result = `SKIPPED (already done): ${JSON.stringify(prior.result)}`;
      } else {
        const out = await tool(action.args);
        env.journal.complete(key, out.summary, now);
        result = out.summary;
      }
    } else {
      const out = await tool(action.args);
      result = out.summary;
    }
  }

  const trace: TraceRow = {
    at: now,
    virtualNow: now,
    trigger: input.trigger,
    agent: input.agent.id,
    context: assembled.manifest,
    contextTokens: assembled.tokens,
    model: input.agent.model,
    promptTokens: answer.inputTokens,
    costUsd: answer.costUsd,
    action,
    policy: decision,
    result,
    simDay: input.simDay,
  };
  env.traces.append(trace);
  return { action, policy: decision, result, trace };
}
