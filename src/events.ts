import fs from "node:fs";
import path from "node:path";

/**
 * Persistence and exactly-once:
 * - the event inbox records each delivered event id with its first result; a
 *   repeat returns that first result and does nothing again;
 * - the effect journal writes intent BEFORE the effect happens and done after;
 *   an effect whose key is already done never runs twice, and a crash between
 *   intent and done is recovered by the caller verifying and completing the row;
 * - checkpoints persist the run state after every step.
 */

export interface JournalRow {
  key: string;
  intent: string;
  state: "intent" | "done";
  result?: unknown;
  at: string;
  done_at?: string;
}

export class EffectJournal {
  private readonly file: string;
  private rows = new Map<string, JournalRow>();

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "effects.json");
    if (fs.existsSync(this.file)) {
      for (const r of JSON.parse(fs.readFileSync(this.file, "utf8")) as JournalRow[]) this.rows.set(r.key, r);
    }
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify([...this.rows.values()], null, 1));
  }

  /** Returns an existing done row's result, or begins a new intent row and returns null. */
  beginIfNew(key: string, intent: string, at: string): { done: boolean; result?: unknown } {
    const row = this.rows.get(key);
    if (row?.state === "done") return { done: true, result: row.result };
    if (row) throw new Error(`journal key ${key} is ${row.state} (crash between intent and done? recover it explicitly)`);
    this.rows.set(key, { key, intent, state: "intent", at });
    this.persist();
    return { done: false };
  }

  complete(key: string, result: unknown, at: string): void {
    const row = this.rows.get(key);
    if (!row) throw new Error(`complete: unknown journal key ${key}`);
    if (row.state === "done") return; // idempotent
    row.state = "done";
    row.result = result;
    row.done_at = at;
    this.persist();
  }

  /** Recovery after a crash: the caller verifies whether the effect landed, then completes or re-runs. */
  pending(): JournalRow[] {
    return [...this.rows.values()].filter((r) => r.state === "intent");
  }

  row(key: string): JournalRow | undefined {
    return this.rows.get(key);
  }
}

export class EventInbox {
  private readonly file: string;
  private seen = new Map<string, unknown>();

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "inbox.json");
    if (fs.existsSync(this.file)) {
      for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, unknown>)) this.seen.set(k, v);
    }
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.seen), null, 1));
  }

  /** Delivers an event once: the first delivery runs the handler, repeats return the first result. */
  async deliver<T>(eventId: string, run: () => T | Promise<T>): Promise<{ delivered: boolean; result: T }> {
    if (this.seen.has(eventId)) return { delivered: false, result: this.seen.get(eventId) as T };
    const result = (await run()) as T;
    this.seen.set(eventId, result);
    this.persist();
    return { delivered: true, result };
  }

  count(): number {
    return this.seen.size;
  }
}

export interface Checkpoint {
  step: number;
  virtualNow: string;
  stage: string;
}

export function saveCheckpoint(dir: string, cp: Checkpoint): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "checkpoint.json"), JSON.stringify(cp, null, 1));
}

export function loadCheckpoint(dir: string): Checkpoint | undefined {
  const f = path.join(dir, "checkpoint.json");
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as Checkpoint) : undefined;
}
