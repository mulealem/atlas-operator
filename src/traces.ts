import fs from "node:fs";
import path from "node:path";
import type { ContextManifestEntry } from "./context.js";
import { debug, problem } from "./debug-log.js";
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
    const step = { step: row.step, trigger: row.trigger, outcome: row.outcome, thought: row.thought, action: row.action, rule: row.policy?.rule, reason: row.reason, result: row.result, market_time: row.virtualNow };
    if (row.outcome === "error") problem("agent_step", row.result, step);
    else debug("agent_step", step);
  }

  /** The highest turn sequence number on record, so turn ids never repeat — not even across a restart. */
  lastTurnSeq(): number {
    try {
      const size = fs.statSync(this.file).size;
      if (size === 0) return 0;
      const fd = fs.openSync(this.file, "r");
      const buf = Buffer.alloc(Math.min(size, 262_144));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      fs.closeSync(fd);
      let last = 0;
      for (const line of buf.toString("utf8").split("\n")) {
        const m = /"turn":"[^"]*?-(\d+)"/.exec(line);
        if (m) last = Math.max(last, Number(m[1]));
      }
      return last;
    } catch {
      return 0;
    }
  }

  byAgent(agent: string): TraceRow[] {
    return this.rows.filter((r) => r.agent === agent);
  }
}
