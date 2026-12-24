/**
 * Approved message templates: the fixed sentences are the owner's; a send
 * only fills the slots. The executor renders, so a message can never drift
 * from the approved text — a changed sentence is a new template, and new
 * templates wait for the owner (rule R10).
 */
import type { TemplateEntry } from "./registries.js";

/** Slots the executor fills from the registry and the directory, never the model. */
export const EXECUTOR_SLOTS = new Set(["first_name", "price_line", "owner_name", "company"]);

export function slotsOf(template: TemplateEntry): string[] {
  return [...new Set([...template.body.matchAll(/\{\{\s*([a-z_]+)\s?\}\}/g)].map((m) => m[1]!))];
}

/** The slots the model fills for this template. */
export function agentSlots(template: TemplateEntry): string[] {
  return slotsOf(template).filter((s) => !EXECUTOR_SLOTS.has(s));
}

export function renderTemplate(template: TemplateEntry, values: Record<string, string>): string {
  return template.body.replace(/\{\{\s*([a-z_]+)\s?\}\}/g, (_, name: string) => values[name] ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

/** What the model is asked for, as one line. */
export function slotRequest(template: TemplateEntry): string {
  const slots = agentSlots(template);
  if (slots.length === 0) return "this template has no slots to fill";
  return `slots to fill (plain prose, no numbers): ${slots.map((s) => `{{${s}}}`).join(", ")}`;
}
