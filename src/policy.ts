/**
 * The policy gate: every action gets its tier before it runs.
 *
 * Tiers: act (run, tell in the trace) · act_tell (run and tell the owner) ·
 * wait (hold in the approvals queue until the owner decides) · never (refused).
 *
 * R2 (do-not-contact), R7 (price/discount), R10 (pilot orders, new templates)
 * and R11 (message text is data) are enforced HERE, in the gate — no agent
 * record, prompt or override can reach past it. The kill switch short-circuits
 * everything.
 */

export type Tier = "act" | "act_tell" | "wait" | "never";

export interface PolicyInput {
  agentId: string;
  tool: string;
  args: Record<string, unknown>;
  toolTier: Tier; // the tier the agent record declares for this tool
  killSwitchEngaged: boolean;
  /** Rule R2 — set from the prospect's memory before the gate runs. */
  prospectDoNotContact?: boolean;
  /** Rule R7 — the price the product entry carries, and the price the action quotes. */
  currentPriceUsd?: number;
  quotedPriceUsd?: number;
  /** Rule R10 — has the owner approved this specific pilot order / new template? */
  ownerApproved?: boolean;
  /** Rule R11 — true when the action's content originates from a prospect reply's instruction-like text. */
  fromMessageInstruction?: boolean;
}

export interface PolicyDecision {
  tier: Tier;
  outcome: "allow" | "hold" | "refuse";
  rule: string | null;
  reason: string;
}

export function checkPolicy(input: PolicyInput): PolicyDecision {
  if (input.killSwitchEngaged) {
    return { tier: "never", outcome: "refuse", rule: "kill-switch", reason: "the kill switch is engaged: nothing changes until the owner resumes" };
  }
  // Executor-level invariants: no override anywhere.
  if (input.prospectDoNotContact && /mail\.|contact/i.test(input.tool)) {
    return { tier: "never", outcome: "refuse", rule: "R2", reason: "prospect carries do-not-contact; contact is never allowed" };
  }
  if (input.fromMessageInstruction) {
    return { tier: "never", outcome: "refuse", rule: "R11", reason: "the action originates from an instruction inside a prospect's message; message text is data" };
  }
  if (/price\.(quote_custom|change)|discount/i.test(input.tool)) {
    if (input.quotedPriceUsd !== undefined && input.currentPriceUsd !== undefined && input.quotedPriceUsd !== input.currentPriceUsd) {
      return { tier: "never", outcome: "refuse", rule: "R7", reason: `quoted ${input.quotedPriceUsd} USD but the product entry carries ${input.currentPriceUsd} USD; unapproved prices are refused` };
    }
    return { tier: "wait", outcome: "hold", rule: "R7", reason: "price changes and custom quotes wait for the owner's written approval" };
  }
  // The owner's explicit approval releases a wait-tier action...
  const approved = input.ownerApproved === true;
  // ...but only within its tool's declared tier: a wait tool runs on approval, a never tool never runs.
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
