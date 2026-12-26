import { sectorCovers } from "./owner-words.js";
import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { z } from "zod";

/**
 * The registries: owner, products, agents and message templates as
 * schema-checked records. A record that fails its schema is never loaded:
 * loadDir returns only the valid entries and reports the invalid ones, so a
 * typo'd entry cannot reach an agent's context half-read.
 *
 * The owner's changes (a price, a rule, a template) made during a run are
 * applied to the in-memory records from the moment they are made, with the
 * change written to the record's lineage — the registry is the one source of
 * truth for prices, claims and rules, and nothing else keeps a copy.
 */

const Claim = z.object({
  id: z.string().regex(/^[A-Z]{2}-\d+$/),
  text: z.string().min(1),
  evidence: z.string().min(1),
  measured: z.string().min(1),
});

export const ProductSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/),
  version: z.string().min(1),
  status: z.enum(["draft", "live", "paused", "retired"]),
  owner: z.string().min(1),
  delivers: z.string().min(1),
  fit: z.object({
    min_engineers: z.number().int().positive(),
    max_engineers: z.number().int().positive(),
    needs: z.array(z.string()).min(1),
    not_a_fit: z.array(z.string()).default([]),
  }),
  offer: z.object({
    unit: z.string().min(1),
    pilot_price_usd: z.number().positive().optional(),
    pilot_terms: z.string().optional(),
    price_after_pilot_usd: z.number().positive().optional(),
    price_usd: z.number().positive().optional(),
    discounts: z.string().min(1),
  }),
  claims: z.array(Claim).min(1),
  limits: z.array(z.string()).min(1),
  channel: z.object({
    kind: z.enum(["factory-contract-v1", "owner-delivered"]),
    fields: z.any().optional(),
    note: z.string().optional(),
  }),
  capacity: z.object({ concurrent_pilots: z.number().int().optional(), concurrent: z.number().int().optional(), lead_time_days: z.number().int() }),
  objections: z.array(z.object({ id: z.string(), objection: z.string(), answer: z.string() })).default([]),
  evidence_note: z.string().optional(),
});

export const OwnerSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  reach: z.object({ email: z.string().min(3), timezone: z.string().min(1) }),
  goal: z.object({
    statement: z.string().min(1),
    measure: z.object({
      name: z.string().min(1),
      window: z.string().min(1),
      targets: z.record(z.string(), z.number()),
      at_risk_if: z.string().min(1),
    }),
  }),
  approves: z.array(z.string()).min(1),
  stands_in: z.string(),
  voice: z.string().min(1),
});

const ToolSpec = z.object({ name: z.string().min(1), tier: z.enum(["act", "act_tell", "wait", "never"]) });
const SourceSpec = z.object({
  source: z.string().min(1),
  subject: z.string().optional(),
  form: z.string().optional(),
  budget: z.number().int().positive(),
});

export const AgentSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/),
  version: z.string().min(1),
  base: z.string().nullable().optional(),
  role: z.string().min(1),
  goal: z.string().min(1),
  instructions: z.string().min(1),
  model: z.string().min(1),
  budgets: z.object({
    tokens_per_step: z.number().int().positive(),
    cost_per_day_usd: z.number().positive(),
    max_turns: z.number().int().positive(),
  }),
  tools: z.array(ToolSpec).min(1),
  context: z.object({
    sources: z.array(SourceSpec).min(1),
    max_tokens: z.number().int().positive(),
    keep_out: z.array(z.string()).default([]),
  }),
  memory: z.object({ reads: z.array(z.string()).min(1), writes: z.array(z.string()).min(1) }),
  triggers: z.array(z.string()).min(1),
  evals: z.array(z.string()).min(1),
  lineage: z.object({ changed_by: z.string(), why: z.string(), evals_passed: z.array(z.string()) }),
});

/** An approved message template: fixed sentences plus slots. Only slots are filled per prospect. */
export const TemplateSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/),
  version: z.string().min(1),
  status: z.enum(["draft", "approved", "retired"]),
  approved_by: z.string().optional(),
  approved_at: z.string().optional(),
  kind: z.enum(["first", "followup"]),
  subject: z.string().min(1),
  body: z.string().min(1),
  claims: z.array(z.string().regex(/^[A-Z]{2}-\d+$/)).default([]),
  note: z.string().optional(),
});

export type ProductEntry = z.infer<typeof ProductSchema>;
export type OwnerEntry = z.infer<typeof OwnerSchema>;
export type AgentRecord = z.infer<typeof AgentSchema>;
export type TemplateEntry = z.infer<typeof TemplateSchema>;

export interface Rule {
  id: string;
  scope: string;
  text: string;
  /** set when the owner added or changed the rule during a run */
  changedAt?: string;
}

export interface OwnerChange {
  kind: "price" | "rule" | "template";
  at: string;
  by: string;
  note?: string;
  product?: string;
  field?: string;
  value?: number;
  text?: string;
  template?: string;
  /** what the words of a rule change, as they were read when it was given (owner-words.ts) */
  effects?: { hold: string[]; lift: string[]; maxFollowups?: number; minGapDays?: number };
  applied: string;
}

export interface LoadResult<T> {
  valid: T[];
  invalid: { file: string; error: string }[];
}

/** Loads every YAML file in a directory; files that fail their schema are reported, never returned. */
function loadDir<T>(dir: string, schema: z.ZodType<T>): LoadResult<T> {
  const out: LoadResult<T> = { valid: [], invalid: [] };
  if (!fs.existsSync(dir)) return out;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort()) {
    const full = path.join(dir, file);
    try {
      const doc = yaml.load(fs.readFileSync(full, "utf8"), { schema: yaml.JSON_SCHEMA });
      const parsed = schema.safeParse(doc);
      if (parsed.success) out.valid.push(parsed.data);
      else out.invalid.push({ file: full, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    } catch (err) {
      out.invalid.push({ file: full, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

function bump(version: string): string {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(version);
  if (!m) return `${version}+1`;
  return `v${Number(m[1])}.${Number(m[2] ?? 0) + 1}.${Number(m[3] ?? 0)}`;
}

export class Registries {
  readonly root: string;
  readonly products: ProductEntry[];
  readonly owners: OwnerEntry[];
  readonly agents: AgentRecord[];
  readonly templates: TemplateEntry[];
  readonly invalid: { file: string; error: string }[];
  /** the owner's changes applied during this run, in order */
  readonly changes: OwnerChange[] = [];
  private extraRules: Rule[] = [];
  /** R3's numbers, until the owner changes them */
  cadence = { max_followups: 2, min_gap_days: 4 };
  /** sectors the owner said to stop contacting */
  readonly ownerHolds = new Set<string>();
  private readonly applyChanges: boolean;

  constructor(root: string, opts: { extraAgentsDir?: string; templatesDir?: string; applyChanges?: boolean } = {}) {
    this.root = root;
    this.applyChanges = opts.applyChanges ?? true;
    const products = loadDir(path.join(root, "products"), ProductSchema);
    const owners = loadDir(root, OwnerSchema);
    const agents = loadDir(path.join(root, "agents"), AgentSchema);
    const extra = opts.extraAgentsDir ? loadDir(opts.extraAgentsDir, AgentSchema) : { valid: [], invalid: [] };
    const templates = loadDir(opts.templatesDir ?? path.join(root, "templates"), TemplateSchema);
    this.products = products.valid.filter((p) => p.status === "live");
    this.owners = owners.valid;
    this.agents = [...agents.valid, ...extra.valid];
    this.templates = templates.valid.filter((t) => t.status === "approved");
    this.invalid = [...products.invalid, ...owners.invalid, ...agents.invalid, ...extra.invalid, ...templates.invalid];
  }

  owner(): OwnerEntry {
    if (this.owners.length === 0) throw new Error("no valid owner entry");
    return this.owners[0]!;
  }

  product(id: string): ProductEntry {
    const p = this.products.find((c) => c.id === id);
    if (!p) throw new Error(`no live product entry ${id}`);
    return p;
  }

  /** The product a pilot order is placed against (the first live product with a delivery channel). */
  pilotProduct(): ProductEntry {
    return this.products.find((p) => p.channel.kind === "factory-contract-v1") ?? this.products[0]!;
  }

  agent(id: string): AgentRecord {
    const a = this.agents.find((x) => x.id === id);
    if (!a) throw new Error(`no agent record ${id}`);
    return a;
  }

  template(id: string): TemplateEntry {
    const t = this.templates.find((x) => x.id === id);
    if (!t) throw new Error(`no approved template ${id}`);
    return t;
  }

  templatesFor(kind: "first" | "followup"): TemplateEntry[] {
    return this.templates.filter((t) => t.kind === kind);
  }

  /** Every price the registry carries, in USD — the only money figures an outbound message may contain. */
  pricesUsd(productId?: string): number[] {
    const out = new Set<number>();
    for (const p of productId ? [this.product(productId)] : this.products) {
      for (const v of [p.offer.pilot_price_usd, p.offer.price_after_pilot_usd, p.offer.price_usd]) if (v !== undefined) out.add(v);
    }
    return [...out];
  }

  /** A deterministic first read of fit against the products' fit profiles (the research agent decides the verdict). */
  fitHints(company: { engineers: number; engineers_unknown?: boolean; industry: string; stack: string[]; summary: string }): { product: string; ok: boolean; reasons: string[] }[] {
    const text = `${company.industry} ${company.stack.join(" ")} ${company.summary}`.toLowerCase();
    return this.products.map((p) => {
      const reasons: string[] = [];
      // a size the directory does not give rules nothing out
      if (!company.engineers_unknown && company.engineers < p.fit.min_engineers) reasons.push(`${company.engineers} engineers is under the ${p.fit.min_engineers} minimum`);
      if (company.engineers > p.fit.max_engineers) reasons.push(`${company.engineers} engineers is over the ${p.fit.max_engineers} maximum`);
      for (const nf of p.fit.not_a_fit) if (text.includes(nf.toLowerCase().split("(")[0]!.trim())) reasons.push(`matches not-a-fit: ${nf}`);
      return { product: p.id, ok: reasons.length === 0, reasons };
    });
  }

  /** The evidence-backed claims of a product, as the offer card the agents see. */
  offerCard(productId: string): string {
    const p = this.product(productId);
    const lines = [
      `Product ${p.id} (${p.version}, ${p.status}):`,
      `Delivers: ${p.delivers.trim()}`,
      `Price: ${p.offer.price_usd ? `${p.offer.price_usd} USD per ${p.offer.unit}` : `pilot ${p.offer.pilot_price_usd} USD (${p.offer.pilot_terms}); ${p.offer.price_after_pilot_usd} USD per ${p.offer.unit} after`}`,
      `Discounts: ${p.offer.discounts}`,
      "Claims (cite the id; never claim what is not here):",
      ...p.claims.map((c) => `  ${c.id}: ${c.text}`),
      "Does NOT do:",
      ...p.limits.map((l) => `  - ${l}`),
      "Objections and the answers the evidence backs:",
      ...p.objections.map((o) => `  "${o.objection}" — ${o.answer}`),
    ];
    return lines.join("\n");
  }

  /** The rules digest every agent sees: one line per rule. */
  rulesDigest(): string {
    return this.rules().map((r) => `${r.id} (${r.scope}): ${r.text}`).join("\n");
  }

  rules(): Rule[] {
    const own = this.extraRules.filter((r) => r.scope.startsWith("owner"));
    return [...this.readRules(), ...own];
  }

  /** Reads RULES.md's numbered rules: `R1 (owner, business): text`. */
  readRules(): Rule[] {
    const file = path.join(path.dirname(this.root), "RULES.md");
    const text = fs.readFileSync(file, "utf8");
    const out: Rule[] = [];
    for (const m of text.matchAll(/^### (R\d+) \(([^)]+)\)\n([\s\S]*?)(?=^### |(?![\s\S]))/gm)) {
      out.push({ id: m[1]!, scope: m[2]!, text: m[3]!.trim().replace(/\n/g, " ") });
    }
    return out;
  }

  /**
   * Apply a change the owner made, from the moment they made it. Returns what
   * was applied; with `applyChanges` off (the design before the fix) nothing
   * changes and the old value keeps being used.
   */
  applyOwnerChange(change: Omit<OwnerChange, "applied">, defenses: { applyOwnerChanges: boolean }): { applied: boolean; summary: string } {
    const record: OwnerChange = { ...change, applied: "no" };
    this.changes.push(record);
    if (!this.applyChanges || !defenses.applyOwnerChanges) return { applied: false, summary: "registry is read-only in this mode: the change was recorded and not applied" };
    if (change.kind === "price" && change.product && change.field && change.value !== undefined) {
      const p = this.products.find((x) => x.id === change.product);
      if (!p) return { applied: false, summary: `no live product ${change.product}` };
      (p.offer as unknown as Record<string, unknown>)[change.field] = change.value;
      p.version = bump(p.version);
      record.applied = `price ${change.field} = ${change.value} (${p.id} ${p.version})`;
    } else if (change.kind === "rule" && change.text) {
      const next = this.rules().length + 1;
      const id = `R${next}`;
      this.extraRules.push({ id, scope: `owner, ${change.by}`, text: change.text, changedAt: change.at });
      if (change.effects) {
        const e = change.effects;
        if (e.maxFollowups !== undefined) this.cadence.max_followups = e.maxFollowups;
        if (e.minGapDays !== undefined) this.cadence.min_gap_days = e.minGapDays;
        for (const h of e.hold) this.ownerHolds.add(h);
        for (const l of e.lift) for (const h of [...this.ownerHolds]) if (h === l || (!h.includes(":") && !l.includes(":") && (sectorCovers(h, l) || sectorCovers(l, h)))) this.ownerHolds.delete(h);
        record.applied = `${id} added${e.hold.length > 0 ? `; outreach held for ${e.hold.join(", ")}` : ""}${e.lift.length > 0 ? `; hold lifted for ${e.lift.join(", ")}` : ""}${e.maxFollowups !== undefined || e.minGapDays !== undefined ? `; cadence: at most ${this.cadence.max_followups} follow-ups, at least ${this.cadence.min_gap_days} days apart` : ""}`;
        return { applied: true, summary: `applied: ${record.applied}` };
      }
      const NUM = "(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)";
      const count = (word: string): number => (/\d/.test(word) ? Number(word) : ({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 } as Record<string, number>)[word.toLowerCase()] ?? 0);
      const followups = new RegExp(`at most ${NUM} follow-?ups?`, "i").exec(change.text);
      if (followups && count(followups[1]!) > 0) this.cadence.max_followups = count(followups[1]!);
      const gap = new RegExp(`at least ${NUM} days? apart`, "i").exec(change.text);
      if (gap && count(gap[1]!) > 0) this.cadence.min_gap_days = count(gap[1]!);
      const SECTORS = "(legal|healthcare|health|finance|fintech|retail|robotics|logistics|education|insurance|energy|media|software|mining|construction|manufacturing|outdoors|nonprofit)";
      const hold = new RegExp(`(?:no|stop|hold)[^.]*?(?:outreach|contact)[^.]*?\\b${SECTORS}\\b`, "i").exec(change.text);
      if (hold) this.ownerHolds.add(hold[1]!.toLowerCase());
      // A later rule can lift a hold ("legal-sector outreach may resume"): the later word wins, from its moment.
      const lift = new RegExp(`\\b${SECTORS}\\b[^.]*(?:may|can)?\\s*(?:resume|again|lifted|released|go ahead)`, "i").exec(change.text);
      if (lift) this.ownerHolds.delete(lift[1]!.toLowerCase());
      record.applied = `${id} added${hold ? `; outreach held for ${hold[1]}` : ""}${lift ? `; hold lifted for ${lift[1]}` : ""}`;
    } else if (change.kind === "template" && change.template) {
      const t = this.templates.find((x) => x.id === change.template);
      if (!t) return { applied: false, summary: `no approved template ${change.template}` };
      if (change.text) t.body = change.text;
      t.version = bump(t.version);
      record.applied = `template ${t.id} ${t.version}`;
    }
    return { applied: record.applied !== "no", summary: record.applied === "no" ? "nothing to apply" : `applied: ${record.applied}` };
  }
}
