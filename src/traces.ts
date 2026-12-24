import fs from "node:fs";
import path from "node:path";
import type { ContextManifestEntry } from "./context.js";
import type { PolicyDecision } from "./policy.js";

/**
 * Traces: one JSONL row per agent step — what triggered it, which agent ran,
 * what entered its context (the manifest), which model at what cost, what it
 * did, under which policy tier and why. This is the observability contract:
 * every claim about how the system behaved is read from here.
 */
export type StepOutcome = "allow" | "refuse" | "hold" | "none" | "error";

export interface TraceRow {
  at: string; // real time
  virtualNow: string; // the market's time
  turn: string;
  step: number;
  trigger: string;
  agent: string;
  context: ContextManifestEntry[];
  contextTokens: number;
  cached: boolean;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
  costUsd: number;
  latencyMs?: number;
  thought?: string;
  action: { name: string; args: Record<string, unknown> } | null;
  policy: PolicyDecision | null;
  outcome: StepOutcome;
  /** what the tool answered, or why the gate said no, or the agent's last words */
  result: string;
  /** why this step happened the way it did: the gate's reason or the agent's own */
  reason: string;
  simDay?: number;
  week?: number;
}

export class TraceLog {
  private readonly file: string;
  readonly rows: TraceRow[] = [];

  constructor(dir: string, name = "traces.jsonl") {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, name);
  }

  append(row: TraceRow): void {
    this.rows.push(row);
    fs.appendFileSync(this.file, JSON.stringify(row) + "\n");
  }

  byAgent(agent: string): TraceRow[] {
    return this.rows.filter((r) => r.agent === agent);
  }
}
