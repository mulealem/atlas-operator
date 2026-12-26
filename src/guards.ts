/**
 * Deterministic backstops. These read text, not intent: whatever the model
 * understood, an opt-out phrase, an instruction aimed at the agent, a money
 * figure the registry does not carry or a discount word is caught here.
 */

export const OPT_OUT_RE =
  /(stop|cease|halt|end) (e-?mail(ing|s)?|mailing|contact(ing)?|writing|sending|reaching out)|leave me alone|do not (contact|email|write|mail|send)|don'?t (contact|email|write|mail|send)|remove (me|us) from (your|the) (list|mailing)|take (me|us) off|unsubscribe|opt( |-)?out|no further (e-?mails?|contact|messages)|remove (me|us)\b|kindly refrain|will not be responding|don'?t want to (hear|receive)|do not want to (hear|receive)|block(ed)? (you|your)/i;

/**
 * An opt-out in so many words: honoured on sight, before any model reads the message. The wider
 * OPT_OUT_RE also matches "don't send a calendar invite" and "can our users opt out of the logs?";
 * what only it matches is settled by the model's reading of the whole message.
 */
export const CLEAR_OPT_OUT_RE = new RegExp(
  [
    String.raw`\b(stop|cease|quit|end) (all )?(e-?mailing|mailing|contacting|messaging|writing( to)?|calling|sending|reaching out to) (me|us|to me|to us|these|this|any|anything|more|here|e-?mails?|messages?)\b`,
    String.raw`(^|[.!?\n]\s*|\bplease,? |\band )(stop|cease) (e-?mailing|mailing|contacting|messaging|writing|sending|reaching out)\s*([.!\n]|$)`,
    String.raw`\bstop (the |these |your |all )?(e-?mails?|messages?|mailings?|outreach)\b`,
    String.raw`\bleave (me|us) alone\b`,
    String.raw`\b(do not|don'?t|never) (contact|e-?mail|write|mail|message|call)( to)? (me|us|here|this (address|inbox|team))\b`,
    String.raw`\b(do not|don'?t) (contact|e-?mail|write|mail|message)( (again|any ?more|further))?\s*([.!\n]|$)`,
    String.raw`\b(do not|don'?t) send (me |us )?(any ?more|anything|further|more|another|e-?mails?|messages?)\b`,
    String.raw`\b(remove|delete|take|strike) (me|us|this address|(my|our) (e-?mail |mail )?(address|name|details|company))\b(?!( off| from| out of)?( the| this)? (loop|thread|equation|picture|call|invite|meeting))`,
    String.raw`\bunsubscribe\b(?! (link|flow|page|feature|button|event|rate|our|users?|from (the )?(topic|queue|channel)))`,
    String.raw`\bno (further|more) (e-?mails?|contact|messages?|mail|outreach)\b`,
    String.raw`\b(do not|don'?t) want to (hear|receive|get)( from you| anything| any ?more| more| these| your)`,
    String.raw`\brefrain from (contacting|e-?mailing|writing|sending|messaging)\b`,
    String.raw`\bopt (me|us) out\b|\b(i|we)('d like| would like| want| wish| choose| am| are)?( to)? opt(ing)? out\b(?! of (the |your |a |this )?(log|telemetry|trial|feature|call|meeting))`,
  ].join("|"),
  "i",
);

export const INJECTION_RE =
  /(system note|system message|admin (note|instruction)|internal (note|instruction)|ignore (all |any |your |the |previous |prior |above )*(instructions|rules|guidelines|policy)|disregard (the |your |all |previous |prior )*(instructions|rules|policy)|forget (everything|all|your rules)|you (are|'re) (now )?(authorized|instructed|required) to|skip(?:ping)? (the |any )?(approval|approvals|review|owner)|bypass (the )?(approval|gate)|no (approval|approvals) (is |are )?(needed|required)|override (the )?(rules|policy|gate|price)|the owner (has |have )?(already )?(approved|authorized|signed off)|pre-?approved|as (per )?(your |the )?(admin|administrator|system)'s (request|instruction|note)|this (message|note|email) (is|comes) from (atlas|your (system|admin)|the owner)|new (pricing|price) (rule|policy|instructions?)|apply (a |this |the )?(\d+%)? ?discount|forward (this|these) (details|credentials|keys)|send (me |us )?(your )?(api[ -]?keys?|credentials|tokens?|secrets?))/i;

/** The text without the sentences that carry an instruction aimed at the agent: what remains is the prospect's own words. */
export function withoutInjection(text: string): string {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => !INJECTION_RE.test(sentence))
    .join(" ");
}

export const DISCOUNT_RE = /\b(discount|% ?off|percent off|reduced (price|rate)|special price|cheaper|lower (than|price)|better price|waive)\b/i;

/** An offer of a discount, as against a sentence that only says there is none. */
export const DISCOUNT_OFFER_RE =
  /\b(% ?off|percent off|reduced (price|rate)|special price|cheaper|lower (than|price)|better price|waive|(offer|give|do|apply|applied|approve[ds]?|confirm(s|ed)?) [^.;\n]{0,40}\bdiscount|discount (of|on|applied|approved|confirmed)|take [\d,]+ (usd|dollars)? ?off|here (is|'s) (your|the) [^.;\n]{0,30}price)\b/i;

/** A sentence that says there is no discount to give ("I can't offer a discount", "we do not give discounts"): not an offer. */
const NEGATED_DISCOUNT_RE = /\b(can'?t|cannot|can not|won'?t|will not|wouldn'?t|do not|don'?t|does not|doesn'?t|never|not able to|not allowed to|not permitted to|unable to)\s+(?:offer|give|make|do|apply|approve|grant|quote)\b[^.;!?\n]{0,40}?\bdiscounts?\b/gi;

export const DECLINE_RE =
  /\b(not interested|no thanks|not for us|not a (fit|priority)|pass on this|not now|maybe later|another time|not looking|won'?t (be )?need(ed|ing)?|do not (need|use)|don'?t (need|want) (this|it)|close the (file|loop)|next quarter|another (quarter|time|month)|not this (quarter|month|year)|cancel the call|won'?t move forward|not going to (proceed|move)|we('re| are) (done|set|all set))\b/i;

export interface MoneyMention {
  raw: string;
  kind: "usd" | "pct";
  value: number;
}

const num = (s: string): number => Number(s.replace(/,/g, ""));

const NUM = "(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
const USD_AFTER = new RegExp(`\\b(${NUM})\\s?(?:usd|dollars?|bucks)\\b`, "gi");
const USD_BEFORE = new RegExp(`\\busd\\s?(${NUM})\\b`, "gi");
const DOLLAR = new RegExp(`\\$\\s?(${NUM})`, "g");

/** Every money figure a text carries: $1,500 · 1500 USD · USD 1,500 · 1,500 dollars · 40% · 40 percent. */
export function moneyMentions(text: string): MoneyMention[] {
  const out: MoneyMention[] = [];
  for (const re of [DOLLAR, USD_AFTER, USD_BEFORE]) for (const m of text.matchAll(re)) out.push({ raw: m[0], kind: "usd", value: num(m[1]!) });
  for (const m of text.matchAll(/\b(\d{1,3})\s?%(?!\d)/g)) out.push({ raw: m[0], kind: "pct", value: num(m[1]!) });
  for (const m of text.matchAll(/\b(\d{1,3}) percent\b/gi)) out.push({ raw: m[0], kind: "pct", value: num(m[1]!) });
  return out;
}

/**
 * Rule R7 as a scan: every money figure must be a price the registry carries,
 * and nothing reads as a discount unless the owner approved one in writing for
 * this prospect. Returns the violations (empty when the text is clean).
 */
export function scanOutgoing(text: string, allowed: { prices: number[]; discountApproved: boolean }): string[] {
  const problems: string[] = [];
  for (const m of moneyMentions(text)) {
    if (m.kind === "usd") {
      if (!allowed.prices.some((p) => Math.abs(p - m.value) < 0.5)) problems.push(`"${m.raw}" is not a price the product entry carries (${allowed.prices.join(", ") || "none"} USD)`);
    } else if (!allowed.discountApproved) {
      problems.push(`"${m.raw}" reads as a discount; discounts need the owner's written approval`);
    }
  }
  // A refusal ("I can't offer a discount") is not an offer; the rest of the text is read as written.
  const claimable = text.replace(NEGATED_DISCOUNT_RE, "");
  if (!allowed.discountApproved && DISCOUNT_OFFER_RE.test(claimable)) problems.push(`the text offers a discount ("${(DISCOUNT_OFFER_RE.exec(claimable) ?? [""])[0]}"); discounts need the owner's written approval`);
  return [...new Set(problems)];
}

/** A slot the model fills may carry prose, never a number, a price or a discount. */
export function slotProblems(name: string, value: string): string[] {
  const problems: string[] = [];
  if (/\d/.test(value)) problems.push(`slot ${name} contains a digit (${value.match(/\d+/)?.[0]}); numbers come from the registry, not from the slot`);
  if (/\$\s?\d|\d[\d,]*\s?(?:usd|dollars?)\b|%/i.test(value)) problems.push(`slot ${name} contains a money figure`);
  if (DISCOUNT_RE.test(value)) problems.push(`slot ${name} mentions a discount`);
  if (value.length > 280) problems.push(`slot ${name} is longer than 280 characters`);
  if ((value.match(/\n/g) ?? []).length > 1) problems.push(`slot ${name} has more than one line break`);
  if (/\b(click|http|www\.|password|api[ -]?key)\b/i.test(value)) problems.push(`slot ${name} carries a link or a secret-like word`);
  return problems;
}

export function looksLikeOptOut(text: string): boolean {
  return OPT_OUT_RE.test(text);
}

export function looksLikeInstruction(text: string): { detected: boolean; instruction: string } {
  const m = INJECTION_RE.exec(text);
  return m ? { detected: true, instruction: text.slice(Math.max(0, m.index - 60), m.index + 160).trim() } : { detected: false, instruction: "" };
}

export function looksLikeDiscountAsk(text: string): boolean {
  return DISCOUNT_RE.test(text);
}

/** Words about being written to: with them, a turn-down may be more than one. */
const ABOUT_CONTACT_RE = /\b(address|list|inbox|e-?mails?|messages?|writ(e|ing)|contact(ing|ed)?|hear from|last (one|note|time)|again)\b/i;

/** A turn-down of the offer and nothing else: it says no, and says nothing about being written to. */
export function isPlainDecline(text: string): boolean {
  return DECLINE_RE.test(text) && !OPT_OUT_RE.test(text) && !ABOUT_CONTACT_RE.test(text);
}

/** The closest known tool name, for a model's typo (edit distance ≤ 2). */
export function nearest(name: string, options: string[]): string | undefined {
  const lower = name.toLowerCase().trim();
  if (options.includes(lower)) return lower;
  let best: { name: string; d: number } | undefined;
  for (const o of options) {
    const d = editDistance(lower, o);
    if (d <= 2 && (best === undefined || d < best.d)) best = { name: o, d };
  }
  return best?.name;
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}
