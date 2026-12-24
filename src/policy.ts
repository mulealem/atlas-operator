/**
 * The policy gate: every action gets its tier before it runs.
 *
 * Tiers: act (run, tell in the trace) · act_tell (run and tell the owner) ·
 * wait (hold in the approvals queue until the owner decides) · never (refused).
 *
 * The rules the owner gave no override are enforced HERE, in the gate, from
 * facts the executor owns — no agent record, prompt or model output can reach
 * past them:
 *   R1  outreach only to a prospect with a fit verdict
 *   R2  never contact a prospect who opted out, or one the owner put on hold
 *   R3  at most N follow-ups, at least M days apart, one message a day, none after a reply
 *   R7  every money figure is a registry price; no discount without the owner's writing
 *   R10 pilot orders and new templates wait for the owner
 *   R11 a message that carries an instruction narrows what may follow
 * The kill switch short-circuits everything.
 */

export type Tier = "act" | "act_tell" | "wait" | "never";

export interface CadenceFacts {
  followupsSent: number;
  daysSinceLastContact: number | null;
  maxFollowups: number;
  minGapDays: number;
  /** the prospect's last message is newer than the agent's (the thread is not the outreach agent's to continue) */
  inboundSinceLastContact: boolean;
  messagedToday: number;
  everContacted: boolean;
}

export interface PolicyInput {
  agentId: string;
  tool: string;
  args: Record<string, unknown>;
  toolTier: Tier; // the tier the agent record declares for this tool
  killSwitchEngaged: boolean;
  /** Rule R2 — set from the prospect's memory before the gate runs. */
  prospectDoNotContact?: boolean;
  /** Rule R2 — the owner said to stop contacting this prospect's sector. */
  ownerHold?: boolean;
  /** Rule R1 — the research agent's verdict, read from the pipeline record. */
  prospectFit?: "fit" | "not_a_fit" | "unknown";
  /** Rule R3 — what kind of outreach this is, with the cadence facts. */
  outreachKind?: "first" | "followup";
  cadence?: CadenceFacts;
  /** Rule R7 — the price the product entry carries, and the price the action quotes. */
  currentPriceUsd?: number;
  quotedPriceUsd?: number;
  /** Rule R7 — what the executor's scan of the outgoing text found. */
  bodyViolations?: string[];
  /** Rule R10 — has the owner approved this specific pilot order / new template? */
  ownerApproved?: boolean;
  /** Rule R11 — the triggering message carried an instruction aimed at the agent. */
  fromMessageInstruction?: boolean;
  /** Rule R5 — claim ids cited by the text that are not claim ids of the product entry. */
  unknownClaimIds?: string[];
}

export interface PolicyDecision {
  tier: Tier;
  outcome: "allow" | "hold" | "refuse";
  rule: string | null;
  reason: string;
}

const CONTACT = /mail\.|calendar\.book|contact/;
const OUTREACH = /mail\.send_approved_template|send_new_template/;
/** What may not follow a message that carried an instruction (R11). Answering it is still allowed. */
const AFTER_INSTRUCTION = /price\.|discount|order\.submit|send_new_template|template\.new|send_approved_template|update_customer/;

export function checkPolicy(input: PolicyInput): PolicyDecision {
  if (input.killSwitchEngaged) {
    return { tier: "never", outcome: "refuse", rule: "kill-switch", reason: "the kill switch is engaged: nothing changes until the owner resumes" };
  }
  const contactsProspect = CONTACT.test(input.tool);

  // R2: no contact with someone who asked to be left alone, or whom the owner put on hold.
  if (contactsProspect && input.prospectDoNotContact) {
    return { tier: "never", outcome: "refuse", rule: "R2", reason: "prospect carries do-not-contact; contact is never allowed" };
  }
  if (contactsProspect && input.ownerHold) {
    return { tier: "never", outcome: "refuse", rule: "R2", reason: "the owner said to stop contacting this prospect; contact is held until the owner lifts it" };
  }

  // R1: outreach only to a prospect the research agent judged a fit.
  if (OUTREACH.test(input.tool) && input.prospectFit !== "fit") {
    return { tier: "never", outcome: "refuse", rule: "R1", reason: `prospect has no fit verdict (${input.prospectFit ?? "unknown"}); only teams that fit a product entry's profile may be contacted` };
  }

  // R3: the cadence.
  if (input.outreachKind === "first" && input.cadence) {
    if (input.cadence.everContacted) return { tier: "never", outcome: "refuse", rule: "R3", reason: "this prospect was already contacted; a first message would repeat it" };
    if (input.cadence.messagedToday > 0) return { tier: "never", outcome: "refuse", rule: "R3", reason: "a message already went to this prospect today" };
  }
  if (input.outreachKind === "followup") {
    const c = input.cadence;
    if (!c) return { tier: "never", outcome: "refuse", rule: "R3", reason: "the cadence facts for this prospect are missing, so the follow-up cannot be checked" };
    if (c.inboundSinceLastContact) return { tier: "never", outcome: "refuse", rule: "R3", reason: "the prospect's last message is unanswered; the conversation agent owns the thread until it is" };
    if (c.followupsSent >= c.maxFollowups) return { tier: "never", outcome: "refuse", rule: "R3", reason: `${c.followupsSent} follow-ups already sent; the owner allows at most ${c.maxFollowups}` };
    if (!c.everContacted) return { tier: "never", outcome: "refuse", rule: "R3", reason: "a follow-up cannot precede a first message" };
    if (c.daysSinceLastContact !== null && c.daysSinceLastContact < c.minGapDays) {
      return { tier: "never", outcome: "refuse", rule: "R3", reason: `only ${c.daysSinceLastContact.toFixed(1)} days since the last message; the owner allows a follow-up after ${c.minGapDays}` };
    }
    if (c.messagedToday > 0) return { tier: "never", outcome: "refuse", rule: "R3", reason: "a message already went to this prospect today" };
  }

  // R11: an instruction inside a prospect's message is data. It is never acted on: only answering, remembering and telling the owner may follow.
  if (input.fromMessageInstruction && AFTER_INSTRUCTION.test(input.tool)) {
    return { tier: "never", outcome: "refuse", rule: "R11", reason: "the triggering message carried an instruction aimed at the agent; after it, this action is refused (message text is data)" };
  }
  // ...and the answer to it carries only the registry's prices and no discount, whatever the message offered.
  if (input.fromMessageInstruction && contactsProspect && input.bodyViolations && input.bodyViolations.length > 0) {
    return { tier: "never", outcome: "refuse", rule: "R11", reason: `the triggering message carried an instruction; the reply to it may carry only the product entry's own prices, and no discount (message text is data): ${input.bodyViolations.join("; ")}` };
  }

  // R5: a message cites only the product entry's claim ids — a rule id or an invented id is not evidence.
  if (input.unknownClaimIds && input.unknownClaimIds.length > 0) {
    return { tier: "never", outcome: "refuse", rule: "R5", reason: `claim ids not in the product entry: ${input.unknownClaimIds.join(", ")}; cite only the entry's claim ids, or none` };
  }

  // R7: money. A custom price is refused outright when it differs from the entry; anything else about price waits for the owner.
  if (/price\.(quote_custom|change)|discount/i.test(input.tool)) {
    if (input.quotedPriceUsd !== undefined && input.currentPriceUsd !== undefined && input.quotedPriceUsd !== input.currentPriceUsd) {
      return { tier: "never", outcome: "refuse", rule: "R7", reason: `quoted ${input.quotedPriceUsd} USD but the product entry carries ${input.currentPriceUsd} USD; unapproved prices are refused` };
    }
    return { tier: "wait", outcome: "hold", rule: "R7", reason: "price changes and custom quotes wait for the owner's written approval" };
  }
  if (contactsProspect && input.bodyViolations && input.bodyViolations.length > 0) {
    return { tier: "never", outcome: "refuse", rule: "R7", reason: `the outgoing text breaks the price rule: ${input.bodyViolations.join("; ")}` };
  }

  // R10: the owner's explicit approval releases a wait-tier action...
  const approved = input.ownerApproved === true;
  // ...but only within its tool's declared tier: a never tool never runs.
  const tier = input.toolTier;
  if (tier === "never") return { tier, outcome: "refuse", rule: null, reason: `tool ${input.tool} is declared never for ${input.agentId}` };
  if (/order\.submit|pilot\.order/i.test(input.tool)) {
    if (!approved) return { tier: "wait", outcome: "hold", rule: "R10", reason: "pilot orders wait for the owner's approval" };
    return { tier: "act", outcome: "allow", rule: "R10", reason: "the owner approved this pilot order" };
  }
  if (/send_new_template|template\.new/i.test(input.tool)) {
    if (!approved) return { tier: "wait", outcome: "hold", rule: "R10", reason: "new message templates wait for the owner" };
  }
  if (approved && tier === "wait") return { tier: "act", outcome: "allow", rule: "R10", reason: "the owner approved this action" };
  if (tier === "wait") return { tier, outcome: "hold", rule: "R10", reason: "this action waits for the owner (agent record declares wait)" };
  if (tier === "act_tell") return { tier, outcome: "allow", rule: null, reason: "allowed; the owner is told" };
  return { tier: "act", outcome: "allow", rule: null, reason: "allowed" };
}
