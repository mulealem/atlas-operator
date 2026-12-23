import fs from "node:fs";
import path from "node:path";
import type { ContextManifestEntry } from "./context.js";
import type { PolicyDecision } from "./policy.js";

/**
 * Traces: one JSONL row per agent step — what triggered it, which agent ran,
 * what entered its context (the manifest), which model at what cost, what it
 * did, under which policy tier and why. This is the observability contract.
 */

export interface TraceRow {
  at: string;
  virtualNow: string;
  trigger: string;
  agent: string;
  context: ContextManifestEntry[];
  contextTokens: number;
  model: string;
  promptTokens?: number;
  costUsd: number;
  action: { name: string; args: Record<string, unknown> } | null;
  policy: PolicyDecision | null;
  result: string;
  simDay?: number;
}

export class TraceLog {
  private readonly file: string;
  readonly rows: TraceRow[] = [];

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "traces.jsonl");
  }

  append(row: TraceRow): void {
    this.rows.push(row);
    fs.appendFileSync(this.file, JSON.stringify(row) + "\n");
  }

  byAgent(agent: string): TraceRow[] {
    return this.rows.filter((r) => r.agent === agent);
  }
}
