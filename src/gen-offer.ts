import fs from "node:fs";
import path from "node:path";
import { Registries } from "./registries.js";

/** Generates OFFER.md from the product entries (never edited by hand). */
export function renderOffer(regs: Registries): string {
  const owner = regs.owner();
  const lines = [
    "# OFFER.md — what the business sells",
    "",
    `Owner: ${owner.name} (${owner.id}). Goal: ${owner.goal.statement}`,
    `Measure: ${owner.goal.measure.name} — ${JSON.stringify(owner.goal.measure.targets)} over ${owner.goal.measure.window}.`,
    "",
    "This file is generated from `registries/products/*.yaml`; the two never disagree.",
    "",
  ];
  for (const p of regs.products) {
    lines.push(`## ${p.id} (${p.version})`, "", p.delivers.trim(), "", "**Who it fits**", "");
    lines.push(`- ${p.fit.min_engineers}–${p.fit.max_engineers} engineers; needs: ${p.fit.needs.join("; ")}`);
    if (p.fit.not_a_fit.length) lines.push(`- Not a fit: ${p.fit.not_a_fit.join("; ")}`);
    lines.push("", "**Price**", "");
    lines.push(p.offer.price_usd ? `- ${p.offer.price_usd} USD ${p.offer.unit}. Discounts: ${p.offer.discounts}` : `- Pilot ${p.offer.pilot_price_usd} USD (${p.offer.pilot_terms}); ${p.offer.price_after_pilot_usd} USD ${p.offer.unit} after. Discounts: ${p.offer.discounts}`);
    lines.push("", "**What it does — claims with their evidence**", "");
    for (const c of p.claims) lines.push(`- ${c.id}: ${c.text} (evidence: \`${c.evidence}\`, measured ${c.measured})`);
    lines.push("", "**What it does not do**", "");
    for (const l of p.limits) lines.push(`- ${l}`);
    if (p.objections.length) {
      lines.push("", "**Objections**", "");
      for (const o of p.objections) lines.push(`- "${o.objection}" — ${o.answer}`);
    }
    lines.push("", `Delivery channel: ${p.channel.kind}${p.channel.note ? ` — ${p.channel.note}` : ""}.`, "");
  }
  return lines.join("\n");
}

export function main(): number {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  const regs = new Registries(path.join(repo, "registries"));
  const rendered = renderOffer(regs);
  const target = path.join(repo, "OFFER.md");
  if (process.argv[2] === "--check") {
    const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    if (existing !== rendered) {
      console.error("OFFER.md drifts from the product entries; regenerate with `node dist/src/gen-offer.js --write`.");
      return 1;
    }
    console.log("OFFER.md matches the product entries.");
    return 0;
  }
  fs.writeFileSync(target, rendered);
  console.log(`wrote ${target}`);
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("gen-offer.js")) process.exit(main());
