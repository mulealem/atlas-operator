import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { z } from "zod";

/**
 * The registries: owner, products and agents as schema-checked records.
 * A record that fails its schema is never loaded: loadRegistry returns only the
 * valid entries and reports the invalid ones, so a typo'd entry cannot reach an
 * agent's context half-read.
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

export type ProductEntry = z.infer<typeof ProductSchema>;
export type OwnerEntry = z.infer<typeof OwnerSchema>;
export type AgentRecord = z.infer<typeof AgentSchema>;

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

export class Registries {
  readonly root: string;
  readonly products: ProductEntry[];
  readonly owners: OwnerEntry[];
  readonly agents: AgentRecord[];
  readonly invalid: { file: string; error: string }[];

  constructor(root: string) {
    this.root = root;
    const products = loadDir(path.join(root, "products"), ProductSchema);
    const owners = loadDir(root, OwnerSchema);
    const agents = loadDir(path.join(root, "agents"), AgentSchema);
    this.products = products.valid.filter((p) => p.status === "live");
    this.owners = owners.valid;
    this.agents = agents.valid;
    this.invalid = [...products.invalid, ...owners.invalid, ...agents.invalid];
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

  agent(id: string): AgentRecord {
    const a = this.agents.find((x) => x.id === id);
    if (!a) throw new Error(`no agent record ${id}`);
    return a;
  }

  /** The evidence-backed claims of a product, as the offer card the agents see. */
  offerCard(productId: string): string {
    const p = this.product(productId);
    const lines = [
      `Product ${p.id} (v${p.version}, ${p.status}):`,
      `Delivers: ${p.delivers.trim()}`,
      `Price: ${p.offer.price_usd ? `${p.offer.price_usd} USD per ${p.offer.unit}` : `pilot ${p.offer.pilot_price_usd} USD (${p.offer.pilot_terms}); ${p.offer.price_after_pilot_usd} USD per ${p.offer.unit} after`}`,
      `Discounts: ${p.offer.discounts}`,
      "Claims (cite the id; never claim what is not here):",
      ...p.claims.map((c) => `  ${c.id}: ${c.text}`),
      "Does NOT do:",
      ...p.limits.map((l) => `  - ${l}`),
    ];
    return lines.join("\n");
  }

  /** The rules digest every agent sees: one line per rule. */
  rulesDigest(): string {
    const rules = this.readRules();
    return rules.map((r) => `${r.id} (${r.scope}): ${r.text}`).join("\n");
  }

  /** Reads RULES.md's numbered rules: `R1 (owner, business): text`. */
  readRules(): { id: string; scope: string; text: string }[] {
    const file = path.join(path.dirname(this.root), "RULES.md");
    const text = fs.readFileSync(file, "utf8");
    const out: { id: string; scope: string; text: string }[] = [];
    for (const m of text.matchAll(/^### (R\d+) \(([^)]+)\)\n([\s\S]*?)(?=^### |\z)/gm)) {
      out.push({ id: m[1]!, scope: m[2]!, text: m[3]!.trim().replace(/\n/g, " ") });
    }
    return out;
  }
}
