/**
 * The tool catalogue: one line per tool, used in every agent's prompt and as
 * the single place a tool's arguments are described.
 */
export const PIPELINE_STAGES = ["contacted", "replied", "qualified", "call_booked", "pilot_signed", "declined", "handed_to_owner", "not_a_fit"];

export const TOOL_HINTS: Record<string, string> = {
  "directory.read": "{company} — the directory card: what they build, their stack, their people and the facts shared freely",
  "directory.ask": "{person, question} — ask one person one question; a fact comes only when asked about what they know (at most two questions per person per week)",
  "memory.read_prospect": "{prospect} — what we know and have committed to about this prospect",
  "memory.write_prospect": "{prospect, text, tags?, supersedes?} — remember one fact or commitment, saying where it came from",
  "memory.write_business": "{text, supersedes?} — a note for the business: the goal, the owner's words, a forecast",
  "offer.read": "{product?} — the product entry: price, claims with their ids, limits, objections",
  "evidence.show": "{claimId} — the claim's text and the file that backs it",
  "pipeline.read": "{} — counts by stage and the prospects in each",
  "pipeline.set_contact": "{prospect, contact} — who the thread is with (a person id)",
  "pipeline.update": `{prospect, stage?, nextAction?, qualified?} — move a prospect's record on (stage: ${PIPELINE_STAGES.join("|")})`,
  "research.verdict": "{prospect, fit: fit|not_a_fit, reasons, ground?, quote?, do_not_contact?} — the fit verdict; outreach is refused without one. not_a_fit needs ground (one of the products' not-a-fit items) and quote (the directory's own words that say so): what it leaves out is unknown, not a no",
  "mail.send_approved_template": "{prospect, person, template, slots: {name: value}} — send an approved template; fill only its slots, with plain prose and no numbers",
  "mail.reply": "{prospect, person, subject, body, claimIds: [..]} — answer the prospect; name the claim ids the body rests on; money only as the product entry has it",
  "mail.update_customer": "{prospect, person, body, statusKey, claimIds?} — a pilot status update to the customer",
  "calendar.slots": "{} — the owner's open slots for a call",
  "calendar.book": "{slot, prospect, person} — book a call the prospect asked for",
  "owner.tell": "{text} — tell the owner something: a hand-off, a risk, a booked call",
  "approvals.request": "{key, action, args, reason} — ask the owner to decide something",
  "order.submit": "{prospect, request_text, person?} — place the approved pilot order on the product's delivery channel",
  "order.status": "{order_id} — the order's state",
  "forecast.record": "{week, expected_calls, expected_pilots, note} — record the forecast before the round",
  "forecast.score": "{week, note} — score last week's forecast against what happened",
  "report.write": "{text} — the weekly report for the owner, naming the goal's measure",
  "rule.propose": "{text} — propose a rule; it takes effect only through the owner",
  "rule.apply": "{text} — a rule the owner has just given in their own message",
  "price.change": "{product, field, value} — waits for the owner",
};

export function toolList(tools: { name: string; tier: string }[]): string {
  return tools.map((t) => `- ${t.name} (${t.tier}): ${TOOL_HINTS[t.name] ?? ""}`).join("\n");
}
