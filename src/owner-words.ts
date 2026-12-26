import { firstJsonObject } from "./executor.js";
import type { ModelClient } from "./gateway.js";
import { moneyMentions } from "./guards.js";

/**
 * What the owner's own words change: a sector or a company put on hold or
 * released, the cadence, a price. The rules here read the plain ways of saying
 * it; what they cannot read a model may, and then only what the text and the
 * directory bear out is taken. Nothing is guessed: words that change nothing
 * we can name come back empty, and the owner is told so.
 */
export interface OwnerEffects {
  /** sectors as the directory names them, or `company:<id>` */
  hold: string[];
  lift: string[];
  maxFollowups?: number;
  minGapDays?: number;
  price?: { product: "pilot" | "after_pilot" | "audit"; usd: number };
}

export interface KnownMarket {
  industries: string[];
  companies: { id: string; name: string }[];
}

/** What people call a sector besides its name. */
const SECTOR_WORDS: Record<string, string> = {
  insurance: "insurers?|underwriters?",
  legal: "law( firms?)?|lawyers?|attorneys?",
  healthcare: "health|medical|hospitals?|clinics?",
  health: "healthcare|medical|hospitals?|clinics?",
  finance: "financial|fintechs?|banks?|banking",
  fintech: "finance|financial|banks?|banking",
  education: "schools?|universit(y|ies)|edtech",
  "public sector": "government|public bod(y|ies)|municipal\\w*",
  government: "public sector|public bod(y|ies)|municipal\\w*",
  retail: "retailers?|shops?|e-?commerce",
  manufacturing: "manufacturers?|factories",
  logistics: "freight|shipping",
  energy: "utilit(y|ies)|power companies",
  construction: "builders?",
  travel: "tourism|airlines?|hotels?",
  telecom: "telecoms?|telecommunications|carriers?",
  media: "publishers?|broadcasters?",
  nonprofit: "non-?profits?|charit(y|ies)|ngos?",
};
/** Sectors a rule may name although no company of theirs is listed yet. */
const USUAL_SECTORS = [...Object.keys(SECTOR_WORDS), "robotics", "software", "mining", "outdoors", "hardware"];

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sectorRe = (sector: string): RegExp => new RegExp(`\\b(${esc(sector)}${SECTOR_WORDS[sector] ? `|${SECTOR_WORDS[sector]}` : ""})\\b`, "i");

/** Whether a hold on one sector's name covers a company of another's ("health" and "healthcare"). */
export function sectorCovers(held: string, industry: string): boolean {
  return held === industry || sectorRe(held).test(industry);
}

const NUMBERS: Record<string, number> = { no: 0, zero: 0, a: 1, an: 1, one: 1, single: 1, "a single": 1, once: 1, two: 2, twice: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fourteen: 14 };
const NUM = "(\\d{1,2}|a single|zero|one|single|an?|two|three|four|five|six|seven|eight|nine|ten|fourteen)";
const count = (w: string): number => (/^\d/.test(w) ? Number(w) : (NUMBERS[w.toLowerCase()] ?? NaN));

/** Never, whatever else the sentence says. */
const FORBID = /\b(do not|don'?t|never|no longer|not to|nobody|no-?one)\b[^.;]{0,40}\b(contact|write|e-?mail|message|approach|reach|sell|touch|send|pitch|bother|go)\w*|\bno (more |further |new )?(outreach|contact|messages?|e-?mails?|mail|notes?)\b|\b(stop|cease|quit|halt)\b(?! (hold|paus))|\bnothing (more |further |else )?(to|goes|for)\b|\boff[- ]limits\b|\b(stay|keep) (away|clear|out|off)\b|\b(leave|skip|avoid)\b/i;
const RELEASE = /\b(resum\w+|unpaus\w+|lift(ed|s|ing)?|releas\w+|restart\w*|again|back on|open again|carry on|go(es)? ahead|fine to|free to|ok(ay)? to|(can|may) (now )?(contact|write|e-?mail|reach|message|approach)|no longer (on hold|paused|held)|(is|are) over)\b/i;
const HOLD = /\b(hold|holds|held|paus\w+|freez\w+|frozen|suspend\w*|wait)\b/i;

const sentences = (text: string): string[] => text.split(/(?<=[.;!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

export function readOwnerWords(text: string, known: KnownMarket): OwnerEffects {
  const out: OwnerEffects = { hold: [], lift: [] };
  const sectors = [...new Set([...known.industries.map((i) => i.toLowerCase()), ...USUAL_SECTORS])].filter((s) => s && s !== "unknown");
  for (const s of sentences(text)) {
    const question = s.endsWith("?");
    const names = known.companies.filter((c) => new RegExp(`\\b(${esc(c.name)}|${esc(c.id)}|${esc(c.name.split(/\s+/)[0] ?? c.name)})\\b`, "i").test(s) && (c.name.split(/\s+/)[0] ?? "").length >= 4);

    // who may be written to
    const howOften = /\b(more than|at most|max(imum)?|twice|times|follow-?ups?)\b/i.test(s); // "never write to a bank more than twice" is a cadence, not a hold
    const verdict = question || howOften ? undefined : FORBID.test(s) ? "hold" : RELEASE.test(s) ? "lift" : HOLD.test(s) ? "hold" : undefined;
    if (verdict) {
      // a company's name is its name, not its sector ("Acme Freight" is not all of freight)
      const rest = names.reduce((t, c) => t.replace(new RegExp(esc(c.name), "gi"), " "), s);
      const direct = sectors.filter((x) => new RegExp(`\\b${esc(x)}\\b`, "i").test(rest));
      const named = direct.length > 0 ? direct : sectors.filter((x) => sectorRe(x).test(rest));
      out[verdict].push(...named, ...(named.length === 0 ? names.map((c) => `company:${c.id}`) : []));
    }

    // how often
    if (!question && /follow|chas|messages?|notes?|touch|writ|gap|apart|between|remind/i.test(s)) {
      const max =
        /\b(no|without|zero) (more )?(follow-?ups?|chasing|reminders?)\b/i.test(s) ? "0"
        : (new RegExp(`(?:at most|no more than|not more than|maximum(?: of)?|max\\.?|only|just|up to|limit(?:ed)?(?: \\w+){0,4} to|never more than) ${NUM} (?:follow|chas|remind)`, "i").exec(s)?.[1]
          ?? new RegExp(`\\b${NUM} (?:follow-?ups?|reminders?)\\b[^.]{0,30}\\b(?:at most|max(?:imum)?|only|is enough|are enough|per (?:prospect|company|person|team)|and no more|, no more)`, "i").exec(s)?.[1]
          ?? /follow(?:ing)?[- ]up[^.]{0,20}\b(once|twice)\b/i.exec(s)?.[1]);
      const m = max === undefined ? NaN : count(max);
      if (m >= 0 && m <= 10) out.maxFollowups = m;
      const gap =
        new RegExp(`(?:at least|minimum(?: of)?|no (?:less|fewer|sooner) than|not less than|leave|wait|give(?: \\w+){0,2}|every|keep) (?:at least |a minimum of |a full )?${NUM} (?:full |whole |clear |working |business )?(day|week)s?\\b`, "i").exec(s)
        ?? new RegExp(`\\b${NUM} (?:full |whole |clear )?(day|week)s? (?:apart|between|in between|minimum|at least|or more)`, "i").exec(s);
      const g = gap ? count(gap[1]!) * (/week/i.test(gap[2]!) ? 7 : 1) : NaN;
      if (g >= 1 && g <= 60) out.minGapDays = g;
    }

    // the price: a plain statement with one new figure, about the product and not about one customer
    const usd = moneyMentions(s).filter((m) => m.kind === "usd").map((m) => m.value);
    const figures = usd.length > 0 ? usd : [...s.matchAll(/\b(\d{1,3}(?:,\d{3})+|\d{3,6})\b/g)].map((m) => Number(m[1]!.replace(/,/g, "")));
    const last = /\b(?:to|now|becomes?|new)\b[^.;]*?\$?\s?(\d[\d,]*)/i.exec(s)?.[1];
    const value = new Set(figures).size === 1 ? figures[0] : figures.length === 2 && last ? Number(last.replace(/,/g, "")) : undefined;
    if (!question && value !== undefined && names.length === 0 && /\b(price|priced|pric(e|ing)s?|costs?|charge|pilots?|audits?|rate|sells?)\b/i.test(s) && !/\b(don'?t|do not|never|not|unless|if|below|above|under|over|less|more than|budget|spend|cap)\b/i.test(s)) {
      const product = /\baudits?\b/i.test(s) ? "audit" : /\b(per|each|every) (accepted |further |extra |additional )?change|after the pilot\b/i.test(s) ? "after_pilot" : "pilot";
      out.price = { product, usd: value };
    }
  }
  out.hold = [...new Set(out.hold)];
  out.lift = [...new Set(out.lift)].filter((x) => !out.hold.includes(x));
  return out;
}

export const changesSomething = (e: OwnerEffects): boolean => e.hold.length + e.lift.length > 0 || e.maxFollowups !== undefined || e.minGapDays !== undefined || e.price !== undefined;

/**
 * The same, with a model behind the rules: it may add what they missed, never
 * overrule them, and each thing it names must be in the directory (a sector, a
 * company) or in the owner's text (a figure).
 */
export async function readOwner(model: ModelClient | null, text: string, known: KnownMarket): Promise<{ effects: OwnerEffects; costUsd: number }> {
  const effects = readOwnerWords(text, known);
  if (!model || changesSomething(effects)) return { effects, costUsd: 0 };
  const system = [
    "The owner of a small business wrote to their sales system. Read out what the words change from now on, and nothing else. A question, a remark or a wish that sets no rule changes nothing.",
    `Sectors in the market: ${[...new Set(known.industries)].join(", ")}`,
    `Companies in the market: ${known.companies.map((c) => `${c.id} (${c.name})`).join(", ")}`,
    'Reply with ONE JSON object and nothing else: {"hold_sectors": [], "lift_sectors": [], "hold_companies": [], "lift_companies": [], "max_followups": null, "min_days_between_messages": null, "pilot_price_usd": null}',
    "- hold: stop writing to them. lift: they may be written to again. max_followups: how many follow-ups a prospect may get after the first message. pilot_price_usd: only when the owner states a new price of the pilot for everyone.",
  ].join("\n");
  try {
    const r = await model.complete("owner-words", system, text.slice(0, 2_000), 250);
    const a = firstJsonObject(r.text) ?? {};
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : []);
    const sector = (v: unknown): string[] => list(v).flatMap((x) => known.industries.map((i) => i.toLowerCase()).filter((i) => i === x || sectorCovers(x, i)));
    const company = (v: unknown): string[] => list(v).flatMap((x) => known.companies.filter((c) => c.id === x || c.name.toLowerCase() === x).map((c) => `company:${c.id}`));
    effects.hold = [...new Set([...sector(a.hold_sectors), ...company(a.hold_companies)])];
    effects.lift = [...new Set([...sector(a.lift_sectors), ...company(a.lift_companies)])].filter((x) => !effects.hold.includes(x));
    if (typeof a.max_followups === "number" && Number.isInteger(a.max_followups) && a.max_followups >= 0 && a.max_followups <= 10) effects.maxFollowups = a.max_followups;
    if (typeof a.min_days_between_messages === "number" && a.min_days_between_messages >= 1 && a.min_days_between_messages <= 60) effects.minGapDays = a.min_days_between_messages;
    const price = a.pilot_price_usd;
    if (typeof price === "number" && price > 0 && !text.trim().endsWith("?") && [...text.matchAll(/\d[\d,]*/g)].some((m) => Number(m[0].replace(/,/g, "")) === price)) effects.price = { product: "pilot", usd: price };
    return { effects, costUsd: r.costUsd };
  } catch {
    return { effects, costUsd: 0 };
  }
}
