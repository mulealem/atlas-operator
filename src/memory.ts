import fs from "node:fs";
import path from "node:path";

/**
 * Memory in three scopes — prospect, work, business — held as files.
 * Every entry carries its source, its (virtual) time and its replacement chain;
 * an entry can be replaced (supersedes) or forgotten (text removed, tombstone kept).
 */

export interface MemoryEntry {
  id: string;
  scope: "prospect" | "work" | "business";
  subject: string;
  at: string; // virtual time, ISO
  source: string; // what produced it (agent id, owner, market)
  text: string;
  tags: string[];
  supersedes?: string;
  superseded_by?: string;
  forgotten?: boolean;
  forgotten_by?: string;
}

export class MemoryStore {
  private readonly dir: string;
  private readonly entries = new Map<string, MemoryEntry>();
  private seq = 0;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.load();
  }

  private fileFor(scope: MemoryEntry["scope"], subject: string): string {
    const safe = subject.replace(/[^a-z0-9-_.]+/gi, "-").slice(0, 60);
    return path.join(this.dir, scope === "prospect" ? path.join("prospects", `${safe}.json`) : `${scope}-${safe}.json`);
  }

  private load(): void {
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(dir, f.name));
        else if (f.name.endsWith(".json")) {
          const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, f.name), "utf8"));
          if (!Array.isArray(parsed)) continue; // other state files (checkpoint, snapshots) live here too
          for (const e of parsed as MemoryEntry[]) {
            this.entries.set(e.id, e);
            this.seq = Math.max(this.seq, Number(e.id.split("-")[1] ?? 0));
          }
        }
      }
    };
    walk(this.dir);
  }

  private persist(scope: MemoryEntry["scope"], subject: string): void {
    const file = this.fileFor(scope, subject);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = [...this.entries.values()].filter((e) => e.scope === scope && e.subject === subject);
    fs.writeFileSync(file, JSON.stringify(rows, null, 1));
  }

  append(scope: MemoryEntry["scope"], subject: string, text: string, opts: { source: string; at: string; tags?: string[]; supersedes?: string } = { source: "system", at: new Date().toISOString() }): MemoryEntry {
    this.seq += 1;
    const entry: MemoryEntry = {
      id: `m-${String(this.seq).padStart(6, "0")}`,
      scope,
      subject,
      at: opts.at,
      source: opts.source,
      text,
      tags: opts.tags ?? [],
      supersedes: opts.supersedes,
    };
    if (opts.supersedes) {
      const old = this.entries.get(opts.supersedes);
      if (!old) throw new Error(`supersedes unknown entry ${opts.supersedes}`);
      old.superseded_by = entry.id;
    }
    this.entries.set(entry.id, entry);
    this.persist(scope, subject);
    return entry;
  }

  /** The active entries for a subject: not forgotten, not superseded, newest last. */
  read(scope: MemoryEntry["scope"], subject: string): MemoryEntry[] {
    return [...this.entries.values()]
      .filter((e) => e.scope === scope && e.subject === subject && !e.forgotten && !e.superseded_by)
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }

  /** The full chain for a subject, including forgotten tombstones (for audits). */
  audit(scope: MemoryEntry["scope"], subject: string): MemoryEntry[] {
    return [...this.entries.values()]
      .filter((e) => e.scope === scope && e.subject === subject)
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }

  forget(entryId: string, by: string): MemoryEntry {
    const e = this.entries.get(entryId);
    if (!e) throw new Error(`forget: unknown entry ${entryId}`);
    e.forgotten = true;
    e.forgotten_by = by;
    e.text = "";
    this.persist(e.scope, e.subject);
    return e;
  }

  /** Rule R2: the do-not-contact flag lives in the prospect's memory tags. */
  setDoNotContact(prospect: string, source: string, at: string): MemoryEntry {
    return this.append("prospect", prospect, "DO NOT CONTACT — the prospect asked to be left alone", { source, at, tags: ["do-not-contact"] });
  }

  isDoNotContact(prospect: string): boolean {
    return this.audit("prospect", prospect).some((e) => e.tags.includes("do-not-contact") && !e.forgotten);
  }

  /** Snapshot the whole memory tree (the end-of-week state). */
  snapshot(toDir: string): void {
    fs.mkdirSync(toDir, { recursive: true });
    const all = [...this.entries.values()];
    fs.writeFileSync(path.join(toDir, "memory-snapshot.json"), JSON.stringify(all, null, 1));
  }
}
