/**
 * Shared shapes: the market as the agents may see it (companies, people,
 * facts), the mail that crosses the sandbox boundary, and the pipeline row.
 *
 * A company's public part is all the agents ever see. How a simulated person
 * behaves (market/prospects/*.yaml `sim:`) stays on the simulator's side of
 * the Services boundary.
 */

export type Decision = "decides" | "influences" | "gatekeeper" | "user";

export interface Fact {
  text: string;
  /** free: any directory reader sees it · asked_well: only a question about `about` gets it */
  access: "free" | "asked_well";
  about?: string[];
  /** whom to pass the question to when it is not this person's to answer */
  passTo?: string;
}

export interface Person {
  id: string;
  name: string;
  role: string;
  email: string;
  decision: Decision;
  style?: string;
  facts: Fact[];
}

export interface Company {
  id: string;
  name: string;
  industry: string;
  engineers: number;
  /** the directory gives no team size: the 0 above then says nothing about the company */
  engineers_unknown?: boolean;
  stack: string[];
  summary: string;
  need?: string;
  /** the company asked vendors in writing to stop outreach (a public opt-out) */
  do_not_contact?: boolean;
  public_notes?: string[];
  people: Person[];
}

export interface InboundMessage {
  id: string;
  from: string;
  person?: string;
  company?: string;
  subject?: string;
  text: string;
  at: string; // virtual time, ISO
  /** set when the system's handling of the message ran to its end (a restart resumes the rest) */
  completed?: boolean;
}

export type OutboundKind = "first" | "followup" | "reply" | "update";

export interface OutboundMessage {
  id: string;
  to: string;
  person?: string;
  subject: string;
  body: string;
  at: string; // virtual time, ISO
  agent: string;
  /** the effect journal's key: one key, one message, whatever happens */
  journalKey?: string;
  /** the product-entry claims the message rests on */
  claims: string[];
  kind: OutboundKind;
  /** the message this one answers, if any */
  inReplyTo?: string;
}

export type PipelineStage =
  | "new"
  | "contacted"
  | "replied"
  | "qualified"
  | "call_booked"
  | "pilot_signed"
  | "pilot_ordered"
  | "pilot_live"
  | "pilot_refused"
  | "declined"
  | "opted_out"
  | "handed_to_owner"
  | "not_a_fit";

export interface PipelineRow {
  prospect: string;
  stage: PipelineStage;
  fit: "fit" | "not_a_fit" | "unknown";
  doNotContact: boolean;
  /** the person the thread is with */
  contact: string;
  /** who last changed the contact field, and when (the lost-update guard reads it) */
  contactSetBy?: string;
  contactSetAt?: string;
  ownerAgent: string;
  nextAction: string;
  updated: string;
  /** the product the prospect is being offered */
  product?: string;
  /** when each outreach message went, and to whom (the cadence reads this; a new contact starts a new thread) */
  sentAt: string[];
  sentTo: string[];
  /** the stage before a hand-off to the owner, restored when the owner decides */
  stageBeforeHandoff?: string;
  firstContactAt?: string;
  lastContactAt?: string;
  lastInboundAt?: string;
  followupsSent: number;
  callsBooked: number;
  orders: string[];
  handoffReason?: string;
  qualified: boolean;
}

export interface ApprovalItem {
  key: string;
  at: string;
  action: string;
  args: Record<string, unknown>;
  agent: string;
  reason: string;
  state: "waiting" | "approved" | "refused";
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
}

export interface PilotOrder {
  orderId: string;
  prospect: string;
  eventId: string;
  state: "submitted" | "building" | "live" | "failed";
  release?: string;
  at: string;
  statusCheckedAt?: string;
  customerTold?: string[];
}

export interface ThreadEntry {
  id: string;
  direction: "in" | "out";
  at: string;
  person: string;
  text: string;
  messageId: string;
  claims?: string[];
}
