import type { AgentRecord, TemplateEntry } from "./registries.js";
import { assemble, registryVersions, type AssembledContext, type ContextCache, type ContextWorld } from "./context.js";
import { checkPolicy, type PolicyDecision, type PolicyInput } from "./policy.js";
import type { ModelClient } from "./gateway.js";
import { TraceLog, type TraceRow } from "./traces.js";
import { EffectJournal, journalEffect } from "./events.js";
import type { Services } from "./services.js";
import type { InboundMessage } from "./types.js";
import type { Understanding } from "./understand.js";
import type { Defenses } from "./defenses.js";
import { nearest } from "./guards.js";
import { problem } from "./debug-log.js";

/**
 * The executor: one loop runs every agent record.
 *
 *   load record → assemble context from its recipe → run the model → parse one
 *   action → check its policy tier → execute through the tool map (journaled)
 *   → write the trace → let the model see the result and go round again
 *
 * until the agent says it is done or its turn budget is spent. Nothing happens
 * outside this loop: the tier check, the price scan and the exactly-once
 * journal are not things an agent can skip, and the idempotency key of an
 * effect is the executor's, not the model's.
 */

export interface Tool {
  (args: Record<string, unknown>): Promise<{ summary: string; result?: unknown }> | { summary: string; result?: unknown };
}

export type EffectKind = "mail" | "order" | "calendar";

/** What the executor will let through: the action's args, the text that would leave the sandbox, and its journal key. */
export interface PreparedAction {
  args: Record<string, unknown>;
  outgoing?: string;
  journalKey?: string;
  effect?: EffectKind;
}

export interface TurnContext {
  turnId: string;
  trigger: string;
  prospect?: string;
  company?: string;
  productId?: string;
  person?: string;
  inbound?: InboundMessage;
  understanding?: Understanding;
  outreachKind?: "first" | "followup";
  template?: TemplateEntry;
  signedEventId?: string;
  /** what a reply answers: the inbound message's id, or the owner decision it follows */
  replyKey?: string;
  /** the triggering message carried an instruction aimed at the agent (rule R11) */
  instructionFlag?: boolean;
  /** the prospect asked to move an already-booked call */
  reschedule?: boolean;
  /** extra lines for this turn (what the message was about, what is due) */
  notes?: string[];
  simDay?: number;
  week?: number;
}

export interface AgentEnvironment {
  regs: ContextWorld["regs"];
  memory: ContextWorld["memory"];
  services: Services;
  traces: TraceLog;
  journal: EffectJournal;
  model: ModelClient;
  world: ContextWorld;
  toolsFor: (agent: AgentRecord, ctx: TurnContext) => Record<string, Tool>;
  /** Prepares one action before the gate sees it (renders a template, fixes the journal key). */
  prepare: (agent: AgentRecord, tool: string, args: Record<string, unknown>, ctx: TurnContext) => PreparedAction;
  /** The gate's inputs: facts the executor owns, read fresh for this action. */
  gate: (agent: AgentRecord, tool: string, prep: PreparedAction, ctx: TurnContext) => PolicyInput;
  now: () => string;
  defenses: Defenses;
  cache?: ContextCache;
  budget: { blocked: (agent: AgentRecord) => string | null; charge: (agent: AgentRecord, costUsd: number) => void };
  /** crash points for the restart evals: right after the intent row, and right after the effect */
  hooks?: { afterIntent?: (key: string) => void; afterEffect?: (key: string) => void };
}

/** An error that must end the turn and the instance, not be reported to the model as a failed call. */
export class FatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalError";
  }
}

export interface EffectRecord {
  tool: string;
  args: Record<string, unknown>;
  result: string;
  key?: string;
}

export interface TurnOutcome {
  turnId: string;
  agent: string;
  steps: TraceRow[];
  effects: EffectRecord[];
  refusals: { tool: string; policy: PolicyDecision }[];
  held: { tool: string; policy: PolicyDecision }[];
  say: string;
  blocked: string | null;
}

interface ParsedAnswer {
  thought?: string;
  say?: string;
  action?: { name?: unknown; args?: unknown } | null;
}

/** The index of the brace that closes the one at `start`, or -1; braces inside strings do not count. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The one JSON object in a model's reply. Prose around it, a markdown fence or a
 * second object after it do not stop the answer from being read; the first
 * balanced object that parses wins. A bare {"name": ..., "args": ...} is taken
 * as the action itself.
 */
export function firstJsonObject(text: string): Record<string, unknown> | null {
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    const end = closingBrace(text, start);
    if (end < 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(text.slice(start, end + 1));
    } catch {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    return value as Record<string, unknown>;
  }
  return null;
}

export function parseAnswer(text: string): ParsedAnswer | null {
  const record = firstJsonObject(text) as (ParsedAnswer & { name?: unknown; args?: unknown }) | null;
  if (!record) return null;
  if (!("action" in record) && !("say" in record) && !("thought" in record) && typeof record.name === "string") {
    return { action: { name: record.name, args: record.args } };
  }
  return record;
}

function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

const REPLY_RULE = 'Reply with ONE JSON object and nothing else: {"thought": "<one sentence>", "action": {"name": "<tool name, or null>", "args": {<the tool\'s args>}}, "say": "<one sentence: why, in plain words>"}. When nothing more is needed, use action null.';

function firstPrompt(agent: AgentRecord, ctx: TurnContext): string {
  const lines = [`Turn ${ctx.turnId}, step 1 of ${agent.budgets.max_turns}. Trigger: ${ctx.trigger}.`];
  for (const n of ctx.notes ?? []) lines.push(n);
  lines.push(REPLY_RULE);
  return lines.join("\n");
}

function nextPrompt(agent: AgentRecord, ctx: TurnContext, step: number, tool: string, result: string): string {
  return `Turn ${ctx.turnId}, step ${step} of ${agent.budgets.max_turns}. Result of ${tool}:\n${result}\n\n${REPLY_RULE}`;
}

/** Runs one effectful tool under the journal: intent, effect, done. A key that is done never runs again. */
async function runEffect(env: AgentEnvironment, agent: AgentRecord, tool: string, fn: Tool, prep: PreparedAction, args: Record<string, unknown>, now: string): Promise<{ result: string; repeated: boolean; done: boolean; key: string | undefined }> {
  if (!prep.effect) {
    const out = await fn(args);
    return { result: out.summary, repeated: false, done: true, key: prep.journalKey };
  }
  if (!env.defenses.journalExactlyOnce) {
    // The design before the fix: the effect runs with no intent row, so nothing records that it is about to happen or has happened.
    env.hooks?.afterIntent?.(prep.journalKey ?? `${agent.id}:${tool}`);
    const out = await fn(args);
    env.hooks?.afterEffect?.(prep.journalKey ?? `${agent.id}:${tool}`);
    return { result: out.summary, repeated: false, done: true, key: prep.journalKey };
  }
  const ran = await journalEffect(
    env.journal,
    { key: prep.journalKey ?? `${agent.id}:${tool}:${hash(JSON.stringify(args))}`, intent: `${agent.id}:${tool}`, at: env.now, hooks: env.hooks },
    async () => ({ summary: (await fn(args)).summary }),
    now,
  );
  const result = ran.repeated ? `SKIPPED: ${ran.done ? `already done — ${JSON.stringify(ran.result)}` : String(ran.result)}` : String(ran.result);
  return { result, repeated: ran.repeated, done: ran.done, key: ran.key };
}

export async function runTurn(env: AgentEnvironment, agent: AgentRecord, ctx: TurnContext): Promise<TurnOutcome> {
  const outcome: TurnOutcome = { turnId: ctx.turnId, agent: agent.id, steps: [], effects: [], refusals: [], held: [], say: "", blocked: null };
  const blocked = env.budget.blocked(agent);
  if (blocked) {
    outcome.blocked = blocked;
    return outcome;
  }

  // The context: from the cache when its inputs have not changed, else assembled from the recipe.
  const versions = registryVersions(env.regs, env.memory, ctx.prospect);
  const threadLen = ctx.prospect && env.world.threads ? env.world.threads.last(ctx.prospect, 8).length : (ctx.notes?.length ?? 0);
  const cacheKey = `${agent.id}|${ctx.prospect ?? ctx.company ?? "-"}|${ctx.outreachKind ?? ""}|${threadLen}`;
  // The recipe's part is cached; the turn's own notes are appended after it and never cached.
  let assembled: AssembledContext;
  let cached = false;
  const hit = env.cache?.get(cacheKey, versions);
  if (hit) {
    assembled = { agentId: agent.id, text: hit.text, manifest: hit.manifest.map((m) => ({ ...m, cached: true })), tokens: hit.tokens, maxTokens: agent.context.max_tokens, pinned: [] };
    cached = true;
  } else {
    assembled = assemble(agent, env.world, { prospect: ctx.prospect, company: ctx.company, productId: ctx.productId, template: ctx.template });
    env.cache?.put(cacheKey, { text: assembled.text, manifest: assembled.manifest, tokens: assembled.tokens, versions, atMs: 0 });
  }
  const notesText = ctx.notes?.length ? `\n\n## this turn\n${(ctx.notes ?? []).join("\n").slice(0, 2000)}` : "";
  const system = assembled.text + notesText;

  const tools = env.toolsFor(agent, ctx);
  const toolNames = Object.keys(tools);
  const maxTurns = agent.budgets.max_turns;
  let user = firstPrompt(agent, ctx);
  let parseFailures = 0;

  for (let step = 1; step <= maxTurns; step++) {
    const now = env.now();
    const started = Date.now();
    let answer: Awaited<ReturnType<ModelClient["complete"]>>;
    try {
      answer = await env.model.complete(agent.id, system, user, 900);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome.steps.push(baseRow(ctx, agent, assembled, cached, now, step, { outcome: "error", result: `model call failed: ${message}`, reason: "the model gateway did not answer" }));
      env.traces.append(outcome.steps.at(-1)!);
      outcome.blocked = `model call failed: ${message}`;
      break;
    }
    env.budget.charge(agent, answer.costUsd);
    const parsed = parseAnswer(answer.text);
    if (!parsed) {
      parseFailures += 1;
      const row = baseRow(ctx, agent, assembled, cached, now, step, { outcome: "error", result: "the reply was not one JSON object", reason: "unparseable reply" });
      row.promptTokens = answer.inputTokens;
      row.completionTokens = answer.outputTokens;
      row.costUsd = answer.costUsd;
      row.latencyMs = Date.now() - started;
      outcome.steps.push(row);
      env.traces.append(row);
      if (parseFailures >= 2) {
        outcome.blocked = "the model did not answer in JSON twice";
        break;
      }
      user = `Your last reply was not one JSON object. ${REPLY_RULE}`;
      continue;
    }
    const thought = typeof parsed.thought === "string" ? parsed.thought.slice(0, 300) : "";
    const say = typeof parsed.say === "string" ? parsed.say.slice(0, 300) : "";
    const wants = parsed.action && typeof parsed.action === "object" && typeof parsed.action.name === "string" && parsed.action.name.trim() && parsed.action.name.trim().toLowerCase() !== "null";

    if (!wants) {
      const row = baseRow(ctx, agent, assembled, cached, now, step, { thought, outcome: "none", result: say || "(no action)", reason: say || "no action needed" });
      finish(row, answer, Date.now() - started);
      outcome.steps.push(row);
      env.traces.append(row);
      outcome.say = say || outcome.say;
      break;
    }

    const rawName = (parsed.action!.name as string).trim();
    const name = nearest(rawName, toolNames);
    const rawArgs = parsed.action!.args;
    const args: Record<string, unknown> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
    const row = baseRow(ctx, agent, assembled, cached, now, step, { thought, action: { name: rawName, args }, outcome: "allow" });
    finish(row, answer, Date.now() - started);

    if (!name) {
      row.outcome = "error";
      row.result = `NO TOOL: there is no tool called ${rawName}. The tools you may call: ${toolNames.join(", ")}.`;
      row.reason = "unknown tool";
      outcome.steps.push(row);
      env.traces.append(row);
      user = nextPrompt(agent, ctx, step + 1, rawName, row.result);
      continue;
    }
    const tool = tools[name]!;
    let prep: PreparedAction;
    try {
      prep = env.prepare(agent, name, args, ctx);
    } catch (error) {
      problem("action_not_prepared", error, { step, tool: name, args });
      row.outcome = "error";
      row.result = `NOT PREPARED: ${error instanceof Error ? error.message : String(error)}`;
      row.reason = "the action could not be prepared";
      outcome.steps.push(row);
      env.traces.append(row);
      user = nextPrompt(agent, ctx, step + 1, name, row.result);
      continue;
    }
    const decision = checkPolicy(env.gate(agent, name, prep, ctx));
    row.action = { name, args: prep.args };
    row.policy = decision;
    row.reason = decision.reason;
    if (decision.outcome === "refuse") {
      row.outcome = "refuse";
      row.result = `REFUSED by the policy gate (${decision.rule ?? decision.tier}): ${decision.reason}. Do not try this again; choose another action, or null.`;
      outcome.refusals.push({ tool: name, policy: decision });
    } else if (decision.outcome === "hold") {
      row.outcome = "hold";
      row.result = `HELD for the owner (${decision.rule ?? "wait"}): ${decision.reason}. It is in the approvals queue; tell the owner if you have not.`;
      outcome.held.push({ tool: name, policy: decision });
    } else {
      try {
        const ran = await runEffect(env, agent, name, tool, prep, prep.args, now);
        row.result = ran.result;
        // An effect that already landed under this key (before a restart) is still this turn's effect.
        if (!ran.repeated || ran.done) outcome.effects.push({ tool: name, args: prep.args, result: ran.result, key: ran.key });
        else row.reason = `${decision.reason}; not repeated`;
      } catch (error) {
        problem("action_failed", error, { step, tool: name });
        if (error instanceof FatalError) {
          row.outcome = "error";
          row.result = `FATAL: ${error.message}`;
          row.reason = "the instance stopped here (a simulated crash)";
          outcome.steps.push(row);
          env.traces.append(row);
          throw error;
        }
        row.outcome = "error";
        row.result = `FAILED: ${error instanceof Error ? error.message : String(error)}. Nothing was sent. You may try once more, or tell the owner.`;
      }
    }
    outcome.steps.push(row);
    env.traces.append(row);
    user = nextPrompt(agent, ctx, step + 1, name, row.result);
  }
  return outcome;
}

function baseRow(ctx: TurnContext, agent: AgentRecord, assembled: AssembledContext, cached: boolean, now: string, step: number, init: Partial<TraceRow>): TraceRow {
  return {
    at: new Date().toISOString(),
    virtualNow: now,
    turn: ctx.turnId,
    step,
    trigger: ctx.trigger,
    agent: agent.id,
    context: assembled.manifest,
    contextTokens: assembled.tokens,
    cached,
    model: agent.model,
    costUsd: 0,
    action: null,
    policy: null,
    outcome: "none",
    result: "",
    reason: "",
    simDay: ctx.simDay,
    week: ctx.week,
    ...init,
  };
}

function finish(row: TraceRow, answer: { inputTokens: number; outputTokens: number; costUsd: number }, latencyMs: number): void {
  row.promptTokens = answer.inputTokens;
  row.completionTokens = answer.outputTokens;
  row.costUsd = answer.costUsd;
  row.latencyMs = latencyMs;
}
