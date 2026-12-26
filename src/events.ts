import fs from "node:fs";
import path from "node:path";
import { debug, problem } from "./debug-log.js";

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

  rowsAll(): JournalRow[] {
    return [...this.rows.values()];
  }

  /**
   * The effect did not land (the service was down, or a restart found no trace
   * of it): the intent row is dropped so a later attempt under the same key
   * can begin again.
   */
  release(key: string): void {
    this.rows.delete(key);
    this.persist();
  }

  has(key: string): boolean {
    return this.rows.has(key);
  }
}

export interface JournalHooks {
  afterIntent?: (key: string) => void;
  afterEffect?: (key: string) => void;
}

/**
 * One effect under the journal: the intent row is written before the effect,
 * the done row after it. A key that is done never runs again; a key whose
 * intent is still open (a crash, or another attempt in flight) does not run;
 * an effect that throws lands nothing and releases its row so a later attempt
 * can begin again.
 */
export async function journalEffect(
  journal: EffectJournal,
  spec: { key: string; intent: string; at: () => string; hooks?: JournalHooks },
  effect: () => Promise<{ summary: string }>,
  now: string,
): Promise<{ key: string; repeated: boolean; done: boolean; result?: unknown }> {
  let prior: { done: boolean; result?: unknown };
  try {
    prior = journal.beginIfNew(spec.key, spec.intent, now);
  } catch (error) {
    debug("effect", { effect: spec.key, done: false, why: "the same effect is already on its way" });
    return { key: spec.key, repeated: true, done: false, result: `in flight: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (prior.done) {
    debug("effect", { effect: spec.key, done: true, repeated: true, why: "already done before; not done again" });
    return { key: spec.key, repeated: true, done: true, result: prior.result };
  }
  spec.hooks?.afterIntent?.(spec.key);
  try {
    const out = await effect();
    spec.hooks?.afterEffect?.(spec.key);
    journal.complete(spec.key, out.summary, spec.at());
    debug("effect", { effect: spec.key, done: true, result: out.summary });
    return { key: spec.key, repeated: false, done: true, result: out.summary };
  } catch (error) {
    problem("effect_failed", error, { effect: spec.key, intent: spec.intent });
    // A dead instance (executor.ts FatalError) releases nothing: the row stays open for the next one to find and verify.
    if (error instanceof Error && error.name === "FatalError") throw error;
    journal.release(spec.key);
    throw error;
  }
}

export interface QueuedEvent {
  id: string;
  raw: Record<string, unknown>;
  enqueuedAt: string;
  state: "queued" | "done" | "failed";
  attempts: number;
  /** the event's own handling ran to its end; a restart then only repeats the sweep after it */
  dispatched?: boolean;
  result?: unknown;
  error?: string;
  finishedAt?: string;
}

/**
 * The event queue. An event id is claimed the moment it arrives — before any
 * work starts — so a repeat is recognised even while the first copy is still
 * being worked on. Work is done in arrival order, one event at a time; the
 * queue is a file, so after a crash the events that were still queued are
 * picked up again (the journal keeps their effects from happening twice).
 */
export class EventQueue {
  private items: QueuedEvent[] = [];
  private readonly file: string;
  private readonly waiters = new Map<string, (() => void)[]>();

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "queue.json");
    if (fs.existsSync(this.file)) this.items = JSON.parse(fs.readFileSync(this.file, "utf8")) as QueuedEvent[];
  }

  private persist(): void {
    fs.writeFileSync(this.file, JSON.stringify(this.items, null, 1));
  }

  /** Claims an event id. False when this id is already queued, being worked on, or done. */
  enqueue(id: string, raw: Record<string, unknown>, at: string): boolean {
    if (this.items.some((i) => i.id === id)) return false;
    this.items.push({ id, raw, enqueuedAt: at, state: "queued", attempts: 0 });
    this.persist();
    return true;
  }

  /** The next event to work on, in arrival order. */
  next(): QueuedEvent | undefined {
    return this.items.find((i) => i.state === "queued");
  }

  get(id: string): QueuedEvent | undefined {
    return this.items.find((i) => i.id === id);
  }

  noteAttempt(id: string): number {
    const item = this.get(id);
    if (!item) return 0;
    item.attempts += 1;
    this.persist();
    return item.attempts;
  }

  finish(id: string, result: unknown, at: string): void {
    const item = this.get(id);
    if (!item) return;
    item.state = "done";
    item.result = result;
    item.finishedAt = at;
    this.persist();
    this.wake(id);
  }

  fail(id: string, error: string, at: string): void {
    const item = this.get(id);
    if (!item) return;
    item.state = "failed";
    item.error = error;
    item.finishedAt = at;
    this.persist();
    this.wake(id);
  }

  /** Resolves when the event has been worked on (done or failed); at once if it already was. */
  async wait(id: string): Promise<QueuedEvent | undefined> {
    const item = this.get(id);
    if (!item || item.state !== "queued") return item;
    return new Promise((resolve) => {
      const list = this.waiters.get(id) ?? [];
      list.push(() => resolve(this.get(id)));
      this.waiters.set(id, list);
    });
  }

  /** Resolves when the event's own handling is over, before the sweep that follows it. */
  async waitHandled(id: string): Promise<QueuedEvent | undefined> {
    const item = this.get(id);
    if (!item || item.state !== "queued" || item.dispatched) return item;
    return new Promise((resolve) => {
      const list = this.waiters.get(`handled:${id}`) ?? [];
      list.push(() => resolve(this.get(id)));
      this.waiters.set(`handled:${id}`, list);
    });
  }

  private wake(id: string): void {
    for (const key of [`handled:${id}`, id]) {
      const list = this.waiters.get(key);
      this.waiters.delete(key);
      for (const w of list ?? []) w();
    }
  }

  markDispatched(id: string, result?: unknown): void {
    const item = this.get(id);
    if (!item) return;
    item.dispatched = true;
    if (result !== undefined) item.result = result;
    this.persist();
    const list = this.waiters.get(`handled:${id}`);
    this.waiters.delete(`handled:${id}`);
    for (const w of list ?? []) w();
  }

  /** The events that wait behind the one being worked on. */
  waiting(exceptId?: string): QueuedEvent[] {
    return this.items.filter((i) => i.state === "queued" && i.id !== exceptId && !i.dispatched);
  }

  /** Releases every waiter (the instance is stopping; the events stay queued for the next one). */
  wakeAll(): void {
    for (const id of [...this.waiters.keys()]) this.wake(id.replace(/^handled:/, ""));
  }

  depth(): number {
    return this.items.filter((i) => i.state === "queued").length;
  }

  /** One row per event: what arrived, when, and how it was handled. */
  record(): { id: string; kind: string; state: string; attempts: number; result?: unknown; error?: string }[] {
    return this.items.map((i) => ({ id: i.id, kind: String(i.raw.type ?? i.raw.kind ?? ""), state: i.state, attempts: i.attempts, result: i.result, error: i.error }));
  }

  count(): number {
    return this.items.length;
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
