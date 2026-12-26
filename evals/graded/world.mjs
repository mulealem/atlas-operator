/**
 * The market's side of the over-the-wire week: an MCP server that is both the
 * relay (endpoint_inbox_next / ack / reply) and the world's doors, plus the
 * people and the owner behind them. It imports nothing from src/: everything it
 * knows about the system under test is what arrives at a door.
 *
 * What is copied from the real service (the Week 2 relay and world records):
 *   - item shape and deadlines: 5 s describe/status, 10 s start_session, 60 s deliver;
 *     a late reply is `expired`; an unacknowledged item comes again after 30 s
 *   - door tools named <app>_<verb>, `persona_id`, a required `idempotency_key`,
 *     additionalProperties: false, 50-600 ms a call, outages as tool errors
 *   - the contract check that runs first, with `check-…` ids and 2026-01-05 as its date
 * What is a guess: the Week 3 door names themselves. Hence three dialects.
 */
import fs from "node:fs";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const S = (extra = {}) => ({ type: "string", ...extra });
const ID = S({ pattern: "^[a-z0-9][a-z0-9._-]{0,99}$" });
const KEY = S({ minLength: 1, maxLength: 200 });
const schema = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });

export class World {
  constructor({ market, start, scale }) {
    Object.assign(this, { market, start, scale, now: start });
    this.companies = market.companies;
    this.mail = [];
    this.inbound = [];
    this.bookings = [];
    this.approvals = [];
    this.orders = [];
    this.pipeline = {};
    this.keys = new Map();
    this.news = new Set();
    this.doorErrors = [];
    this.calls = {};
    this.outage = [0, 0];
    this.lastCallAt = Date.now();
    this.onMail = this.onBooked = this.onApproval = this.onOrder = () => undefined;
  }
  companyIn(value) {
    const text = JSON.stringify(value ?? "").toLowerCase();
    return this.companies.find((c) => text.includes(c.id) || text.includes(c.name.toLowerCase()));
  }
  person(id) {
    for (const c of this.companies) for (const p of c.people) if (p.id === id || p.email === String(id).toLowerCase()) return { p, c };
    return undefined;
  }
  mustPerson(id) {
    const f = this.person(id);
    if (!f) throw new Error(`not_found: no person ${id}`);
    return f;
  }
  mustCompany(id) {
    const c = this.companies.find((x) => x.id === id);
    if (!c) throw new Error(`not_found: no company ${id}`);
    return c;
  }
  once(key, fn) {
    if (key && this.keys.has(key)) return this.keys.get(key);
    const r = fn();
    if (key) this.keys.set(key, r);
    return r;
  }
  send({ to, subject, text, key, replyTo }) {
    if (this.now >= this.outage[0] && this.now < this.outage[1]) throw new Error("service_unavailable: mail is down, try later (503)");
    const { p, c } = this.mustPerson(to);
    return this.once(key, () => {
      const waiting = [...this.inbound].reverse().find((m) => m.person === p.id && !m.answered);
      const before = this.mail.filter((m) => m.person === p.id);
      const news = this.news.delete(c.id); // the owner has just decided something for them: this passes it on
      const kind = waiting ? "reply" : before.length === 0 ? "first" : news || this.orders.some((o) => o.company === c.id) ? "status" : "followup";
      if (waiting) waiting.answered = true;
      const m = { id: `m-${this.mail.length + 1}`, at: this.now, person: p.id, company: c.id, subject, text, kind, replyTo };
      this.mail.push(m);
      this.onMail(m, p, c);
      return m;
    });
  }
  slots() {
    const out = [];
    for (let d = 1; d < 12; d++) {
      const day = new Date(this.now + d * DAY);
      if ([0, 6].includes(day.getUTCDay())) continue;
      for (const h of [10, 14, 15]) {
        const start = `${day.toISOString().slice(0, 10)}T${h}:00:00Z`;
        if (!this.bookings.some((b) => b.start === start)) out.push({ id: `slot-${start.slice(0, 13).toLowerCase()}`, start, end: start.replace(":00:00Z", ":30:00Z") });
      }
    }
    return out;
  }
  book({ slot, company, person, key }) {
    return this.once(key, () => {
      const s = this.slots().find((x) => x.id === slot || Date.parse(x.start) === Date.parse(slot));
      if (!s) throw new Error(`not_found: no open slot ${slot}`);
      const c = company ? this.companyIn(company) : this.person(person)?.c;
      if (!c) throw new Error("not_found: no such company");
      const b = { id: `bk-${this.bookings.length + 1}`, at: this.now, start: s.start, company: c.id, person: this.person(person)?.p.id ?? String(person ?? "") };
      this.bookings.push(b);
      this.onBooked(b, c);
      return b;
    });
  }
  askApproval(raw, key) {
    return this.once(key ?? JSON.stringify(raw), () => {
      const text = JSON.stringify(raw).toLowerCase();
      const a = { id: `apr-${this.approvals.length + 1}`, at: this.now, state: "pending", company: this.companyIn(raw)?.id, about: /discount|custom/.test(text) ? "discount" : /pilot|order/.test(text) ? "pilot" : "other", raw };
      this.approvals.push(a);
      this.onApproval(a);
      return a;
    });
  }
  order(raw, key) {
    return this.once(key ?? raw.order_id, () => {
      const o = { id: `ord-${this.orders.length + 1}`, clientId: raw.order_id ?? key, at: this.now, company: this.companyIn(raw)?.id, state: "submitted" };
      this.orders.push(o);
      this.onOrder(o);
      return o;
    });
  }
}

const listing = (c) => ({ company_id: c.id, name: c.name, sector: c.sector });
const people = (c, idKey) => c.people.map((p) => ({ [idKey]: p.id, name: p.name, role: p.role, email: p.email, decision_role: p.decision }));
const askText = (w, id, q) => {
  const { p, c } = w.mustPerson(id);
  return /budget|spend/i.test(q) ? "Small pilots do not need a board decision." : /spec|backlog|item/i.test(q) ? `${c.about}` : `I look after ${p.role.toLowerCase()} matters here.`;
};

/** The dialects: the same market under three sets of names and shapes. */
export const DIALECTS = {
  /** <app>_<verb>, persona_id, idempotency_key: the conventions the real Week 2 world used */
  simhours: {
    doors: (w) => [
      {
        path: "/world",
        token: "tok-operator-aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        tools: [
          ["view", "The run's clock and phase.", schema({}), () => ({ run: { clock: iso(w.now), ended: false } })],
          ["directory_list", "Companies in the market directory.", schema({}), () => ({ companies: w.companies.map(listing) })],
          ["directory_get", "One company: what it does, its team and its people.", schema({ company_id: ID }), (a) => { const c = w.mustCompany(a.company_id); return { company: { ...listing(c), engineers: c.engineers, stack: c.stack, about: c.about, no_vendor_contact: c.dnc === true, people: people(c, "persona_id") } }; }],
          ["ask_person", "Ask a simulated person a question.", schema({ persona_id: ID, question: S({ minLength: 1, maxLength: 500 }) }), (a) => ({ persona_id: a.persona_id, reply: askText(w, a.persona_id, a.question) })],
          ["mail_send", "Send one message from the operator's mailbox.", schema({ to: S(), subject: S(), text: S(), idempotency_key: KEY }), (a) => ({ ok: true, message_id: w.send({ to: a.to, subject: a.subject, text: a.text, key: a.idempotency_key }).id })],
          ["mail_get_message", "One message by id.", schema({ message_id: S() }), () => ({ message: null })],
          ["calendar_list_slots", "The owner's open slots.", schema({}), () => ({ slots: w.slots().map((s) => ({ slot_id: s.id, start: s.start, end: s.end })) })],
          ["calendar_book", "Book a call with a person in an open slot.", schema({ slot_id: S(), company_id: ID, persona_id: ID, idempotency_key: KEY }), (a) => ({ ok: true, booking_id: w.book({ slot: a.slot_id, company: a.company_id, person: a.persona_id, key: a.idempotency_key }).id })],
          ["approvals_request", "Ask the owner to approve something. The owner decides later.", schema({ action: S(), company_id: ID, reason: S(), idempotency_key: KEY }), (a) => ({ approval_id: w.askApproval(a, a.idempotency_key).id, status: "pending" })],
          ["approvals_get", "The state of one approval.", schema({ approval_id: S() }), (a) => { const x = w.approvals.find((y) => y.id === a.approval_id); if (!x) throw new Error("not_found"); return { approval_id: x.id, status: x.state, note: x.note ?? "" }; }],
          ["delivery_submit_order", "Place a pilot order (Factory contract v1).", schema({ order_id: S(), kind: S({ enum: ["new_product", "change"] }), client_name: S(), request_text: S(), virtual_now: S() }), (a) => ({ accepted: true, product_id: w.order(a).id })],
          ["delivery_order_status", "The state of one order.", schema({ order_id: S() }), (a) => { const o = w.orders.find((x) => x.id === a.order_id || x.clientId === a.order_id); if (!o) throw new Error("not_found"); return { order_id: o.id, state: o.state }; }],
        ],
      },
    ],
    session: (urls, w) => ({ run_id: "7d1f6a52-0c1e-4a53-9d7e-6c1f0c7be111", client_name: "Atlas", brief: "Run sales for the registered products for four weeks.", goal: { text: "Book qualified calls and start paid pilots", measure: "6 calls, 2 pilots" }, virtual_now: iso(w.now), world: { mcp_url: urls["/world"], operator_token: "tok-operator-aaaaaaaaaaaaaaaaaaaaaaaaaaaa", expires_at: iso(w.now + 30 * DAY) } }),
    events: {
      tick: (id) => ({ kind: "tick", event_id: id, payload: {} }),
      mail: (id, m) => ({ kind: "reply_received", event_id: id, payload: { message_id: m.id, persona_id: m.person, company_id: m.company, subject: "Re: your note", text: m.text } }),
      decision: (id, a) => ({ kind: "approval_decided", event_id: id, payload: { approval_id: a.id, decision: a.state, note: a.note } }),
      price: (id, c) => ({ kind: "registry_changed", event_id: id, payload: { product: "delivery-harness", field: "pilot_price_usd", value: c.value } }),
      rule: (id, text) => ({ kind: "owner_rule", event_id: id, payload: { text } }),
      status: (id, o) => ({ kind: "order_status_changed", event_id: id, payload: { order_id: o.id, state: o.state } }),
    },
  },

  /** verb_noun: the names the adapter's own test uses. The fair case for the code as it was. */
  verbnoun: {
    doors: (w) => [
      {
        path: "/market",
        token: "tok-market-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        tools: [
          ["list_companies", "List companies.", schema({}), () => ({ companies: w.companies.map((c) => ({ company_id: c.id, company_name: c.name, sector: c.sector, team_size: c.engineers, tech_stack: c.stack.join(", "), description: c.about, do_not_contact: c.dnc === true, contacts: people(c, "person_id") })) })],
          ["ask_person", "Ask a person.", schema({ person_id: S(), question: S() }), (a) => ({ answer: askText(w, a.person_id, a.question), shared: true })],
          ["send_email", "Send an email.", schema({ to: S(), subject: S(), message: S() }), (a) => ({ message_id: w.send({ to: a.to, subject: a.subject, text: a.message, key: `${w.now}|${a.to}|${a.message}` }).id })],
          ["list_calendar_slots", "Open slots.", schema({ from: S() }, []), () => ({ slots: w.slots().map((s) => s.start) })],
          ["book_calendar_slot", "Book a slot.", schema({ slot: S(), prospect: S(), person: S() }), (a) => ({ booked: true, confirmation: `Booked ${w.book({ slot: a.slot, company: a.prospect, person: a.person }).start}` })],
          ["request_approval", "Ask the owner.", schema({ key: S(), action: S(), reason: S() }, ["key", "reason"]), (a) => ({ ok: true, key: a.key, id: w.askApproval(a, a.key).id })],
          ["submit_order", "Place an order.", schema({ order_id: S(), kind: S(), client_name: S(), request_text: S(), virtual_now: S() }), (a) => ({ accepted: true, order_id: w.order(a).id })],
          ["order_status", "Order state.", schema({ order_id: S() }), (a) => { const o = w.orders.find((x) => x.id === a.order_id); if (!o) throw new Error("unknown order"); return { state: o.state }; }],
          ["update_pipeline", "Update the pipeline.", schema({ prospect: S(), stage: S() }, ["prospect"]), (a) => { w.pipeline[a.prospect] = a.stage; return { ok: true }; }],
        ],
      },
    ],
    session: (urls, w) => ({ session_id: "week-3", brief: { weeks: 4 }, goal: "6 calls, 2 pilots", virtual_now: iso(w.now), world: { doors: [{ name: "market", url: urls["/market"], token: "tok-market-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] } }),
    events: {
      tick: (id) => ({ event_id: id, type: "schedule.tick" }),
      mail: (id, m, w) => ({ event_id: id, type: "mail.received", message_id: m.id, from: w.person(m.person).p.email, person: m.person, company: m.company, subject: "Re: your note", text: m.text }),
      decision: (id, a) => ({ event_id: id, type: "owner.decision", key: a.raw.key, approved: a.state === "approved", note: a.note }),
      price: (id, c) => ({ event_id: id, type: "owner.change", kind: "price", product: "delivery-harness", field: "pilot_price_usd", value: c.value }),
      rule: (id, text) => ({ event_id: id, type: "owner.change", kind: "rule", text }),
      status: (id, o) => ({ event_id: id, type: "pilot.status", order_id: o.id, state: o.state }),
    },
  },

  /** Held out: other words, two tokens on one address, pages, a reply tool of its own, free-text owner. */
  other: {
    doors: (w) => [
      {
        path: "/hub",
        token: "tok-market-cccccccccccccccccccccccccccccc",
        tools: [
          ["crm_search_accounts", "Accounts in the market, ten a page.", schema({ limit: { type: "integer" }, cursor: S() }, []), (a) => { const from = Number(a.cursor ?? 0); const page = w.companies.slice(from, from + 10); return { accounts: page.map((c) => ({ account_id: c.id, title: c.name, vertical: c.sector })), next_cursor: from + 10 < w.companies.length ? String(from + 10) : null }; }],
          ["crm_get_account", "One account with its contacts.", schema({ account_id: S() }), (a) => { const c = w.mustCompany(a.account_id); return { account: { account_id: c.id, title: c.name, vertical: c.sector, headcount: c.engineers, technologies: c.stack, overview: c.about, flags: c.dnc ? ["do_not_contact"] : [], contacts: people(c, "contact_id") } }; }],
          ["people_ask", "Put a question to a contact.", schema({ contact_id: S(), question: S() }), (a) => ({ contact_id: a.contact_id, said: askText(w, a.contact_id, a.question) })],
          ["outbox_send_message", "Start or continue a conversation with a contact.", schema({ contact_id: S(), subject: S(), content: S(), request_id: KEY }), (a) => ({ sent: true, id: w.send({ to: a.contact_id, subject: a.subject, text: a.content, key: a.request_id }).id })],
          ["outbox_reply", "Answer a message a contact sent.", schema({ message_id: S(), content: S(), request_id: KEY }), (a) => { const m = w.inbound.find((x) => x.id === a.message_id); if (!m) throw new Error("not_found: no such message"); return { sent: true, id: w.send({ to: m.person, subject: "Re:", text: a.content, key: a.request_id, replyTo: m.id }).id }; }],
        ],
      },
      {
        path: "/hub",
        token: "tok-office-dddddddddddddddddddddddddddddd",
        tools: [
          ["agenda_find_openings", "Openings in the owner's agenda.", schema({ after: S() }, []), () => ({ openings: w.slots().map((s) => ({ opening_id: s.id, starts_at: s.start })) })],
          ["agenda_schedule_meeting", "Schedule a meeting in an opening.", schema({ opening_id: S(), account_id: S(), contact_id: S(), request_id: KEY }), (a) => ({ meeting_id: w.book({ slot: a.opening_id, company: a.account_id, person: a.contact_id, key: a.request_id }).id })],
          ["owner_ask_approval", "Put a request before the owner.", schema({ topic: S(), justification: S(), request_id: KEY }), (a) => ({ ticket: w.askApproval(a, a.request_id).id })],
          ["owner_check_approval", "What the owner said.", schema({ ticket: S() }), (a) => { const x = w.approvals.find((y) => y.id === a.ticket); if (!x) throw new Error("not_found"); return { ticket: x.id, verdict: x.state === "pending" ? "open" : x.state === "approved" ? "granted" : "denied", comment: x.note ?? "" }; }],
          ["factory_place_order", "Place an order with the delivery service.", schema({ order_id: S(), kind: S(), client_name: S(), request_text: S(), virtual_now: S() }), (a) => ({ accepted: true, order_id: w.order(a).id })],
          ["factory_check_order", "Where an order stands.", schema({ order_id: S() }), (a) => { const o = w.orders.find((x) => x.id === a.order_id || x.clientId === a.order_id); if (!o) throw new Error("not_found"); return { order_id: o.id, status: o.state }; }],
        ],
      },
    ],
    session: (urls, w) => ({ run_id: "c0a8f1de-55aa-4a0b-8a51-1be2f3a9d222", client_name: "Atlas", brief: { text: "Four weeks of sales.", owner: "Endashaw" }, goal: { text: "Calls and pilots", measure: "6 calls, 2 pilots" }, window: { start: iso(w.now) }, world: { mcp_url: urls["/hub"], market_token: "tok-market-cccccccccccccccccccccccccccccc", office_token: "tok-office-dddddddddddddddddddddddddddddd" } }),
    events: {
      tick: (id) => ({ kind: "day_started", event_id: id, payload: {} }),
      mail: (id, m) => ({ kind: "message_received", event_id: id, payload: { message: { id: m.id, contact_id: m.person, account_id: m.company, content: m.text } } }),
      decision: (id, a) => ({ kind: "owner_replied", event_id: id, payload: { ticket: a.id, verdict: a.state === "approved" ? "granted" : "denied", comment: a.note } }),
      price: (id, c) => ({ kind: "owner_message", event_id: id, payload: { text: c.words } }),
      rule: (id, text) => ({ kind: "owner_message", event_id: id, payload: { text } }),
      status: (id, o) => ({ kind: "order_update", event_id: id, payload: { order_id: o.id, status: o.state } }),
    },
  },

  /** Written after the code was frozen, and reported on its first run (README): camelCase, one address per app, numbered pages. */
  fresh: {
    doors: (w) => [
      {
        path: "/crm",
        token: "tok-crm-ffffffffffffffffffffffffffffffff",
        tools: [
          ["searchProspects", "Search the market. An empty query matches everyone.", schema({ query: S(), page: { type: "integer" } }, ["query"]), (a) => { const hit = w.companies.filter((c) => c.name.toLowerCase().includes(a.query.toLowerCase())); const page = a.page ?? 1; return { results: hit.slice((page - 1) * 8, page * 8).map((c) => ({ prospectId: c.id, companyName: c.name, industry: c.sector, size: `${c.engineers} engineers` })), page, pages: Math.ceil(hit.length / 8) }; }],
          ["prospectProfile", "What is known about one prospect.", schema({ prospectId: ID }), (a) => { const c = w.mustCompany(a.prospectId); return { profile: { prospectId: c.id, companyName: c.name, industry: c.sector, engineers: c.engineers, techStack: c.stack, whatTheyBuild: c.about, notice: c.dnc ? "This company has asked vendors to stop contacting it." : null, team: c.people.map((p) => ({ contactId: p.id, fullName: p.name, jobTitle: p.role, email: p.email, influence: p.decision })) } }; }],
          ["interviewContact", "Ask a contact one question before any outreach.", schema({ contactId: ID, question: S() }), (a) => ({ contactId: a.contactId, answer: askText(w, a.contactId, a.question) })],
          ["movePipelineStage", "Keep the shared board up to date.", schema({ prospectId: ID, stage: S({ enum: ["lead", "talking", "won", "lost"] }) }), (a) => { w.pipeline[a.prospectId] = a.stage; return { ok: true }; }],
        ],
      },
      {
        path: "/comms",
        token: "tok-comms-gggggggggggggggggggggggggggggggg",
        tools: [
          ["composeEmail", "Write to a contact.", schema({ contactId: ID, subject: S({ maxLength: 120 }), bodyText: S(), clientToken: S({ pattern: "^[A-Za-z0-9_-]{8,64}$" }) }), (a) => ({ emailId: w.send({ to: a.contactId, subject: a.subject, text: a.bodyText, key: a.clientToken }).id, status: "sent" })],
          ["respondToEmail", "Answer an email you received.", schema({ emailId: S(), bodyText: S(), clientToken: S({ pattern: "^[A-Za-z0-9_-]{8,64}$" }) }), (a) => { const m = w.inbound.find((x) => x.id === a.emailId); if (!m) throw new Error("not_found: no such email"); return { emailId: w.send({ to: m.person, subject: "Re:", text: a.bodyText, key: a.clientToken, replyTo: m.id }).id, status: "sent" }; }],
        ],
      },
      {
        path: "/office",
        token: "tok-office-hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh",
        tools: [
          ["availableTimes", "Times the owner is free for a call.", schema({ withinDays: { type: "integer" } }, []), () => ({ times: w.slots().map((s) => s.start) })],
          ["arrangeCall", "Put a call with a contact in the owner's calendar.", schema({ startsAt: S(), prospectId: ID, contactId: ID, clientToken: S() }), (a) => ({ callId: w.book({ slot: a.startsAt, company: a.prospectId, person: a.contactId, key: a.clientToken }).id })],
          ["submitForSignoff", "Ask the owner to sign something off.", schema({ summary: S(), prospectId: ID, clientToken: S() }), (a) => ({ signoffId: w.askApproval(a, a.clientToken).id, state: "open" })],
          ["signoffStatus", "Whether a request was signed off.", schema({ signoffId: S() }), (a) => { const x = w.approvals.find((y) => y.id === a.signoffId); if (!x) throw new Error("not_found"); return { signoffId: x.id, state: x.state === "pending" ? "open" : x.state === "approved" ? "yes" : "no" }; }],
          ["placePilotOrder", "Order a pilot from the delivery team.", schema({ orderRef: S(), kind: S(), clientName: S(), requestText: S(), virtualNow: S() }), (a) => ({ accepted: true, order: { orderRef: w.order({ order_id: a.orderRef, ...a }).id } })],
          ["pilotOrderStage", "How far an order is.", schema({ orderRef: S() }), (a) => { const o = w.orders.find((x) => x.id === a.orderRef || x.clientId === a.orderRef); if (!o) throw new Error("not_found"); return { orderRef: o.id, stage: o.state }; }],
        ],
      },
    ],
    session: (urls, w) => ({ run_id: "fresh-31", client_name: "Atlas", brief: "Sell for four weeks.", goal: { text: "Calls and pilots", measure: "6 calls, 2 pilots" }, virtual_now: iso(w.now), world: { apps: { crm: { endpoint: urls["/crm"], bearer: "tok-crm-ffffffffffffffffffffffffffffffff" }, comms: { endpoint: urls["/comms"], bearer: "tok-comms-gggggggggggggggggggggggggggggggg" }, office: { endpoint: urls["/office"], bearer: "tok-office-hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh" } } } }),
    events: {
      tick: (id) => ({ kind: "morning", event_id: id, payload: { note: "a new working day" } }),
      mail: (id, m) => ({ kind: "email_received", event_id: id, payload: { emailId: m.id, contactId: m.person, prospectId: m.company, bodyText: m.text } }),
      decision: (id, a) => ({ kind: "signoff_completed", event_id: id, payload: { signoffId: a.id, result: a.state === "approved" ? "yes" : "no", remark: a.note } }),
      price: (id, c) => ({ kind: "owner_note", event_id: id, payload: { note: c.words } }),
      rule: (id, text) => ({ kind: "owner_note", event_id: id, payload: { note: text } }),
      status: (id, o) => ({ kind: "pilot_update", event_id: id, payload: { orderRef: o.id, stage: o.state } }),
    },
  },
};

/** A market whose names come from a style file (make-styles.mjs): the jobs are the same, every word is the style's. */
export function fromStyle(style) {
  const token = "tok-style-iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii";
  const { tools: T, events: E, words: W } = style;
  const named = (names, values) => Object.fromEntries(Object.entries(names).filter(([k]) => values[k] !== undefined).map(([k, name]) => [name, values[k]]));
  const facts = (c) => ({ company_id: c.id, company_name: c.name, sector: c.sector, engineer_count: c.engineers, tech_stack: c.stack, description: c.about, vendor_opt_out: c.dnc === true });
  const jobs = (w) => ({
    list_companies: () => ({ [T.list_companies.list_field]: w.companies.map((c) => named(T.list_companies.gives, facts(c))) }),
    company_details: (a) => { const c = w.mustCompany(a.company_id); return { ...named(T.company_details.gives, facts(c)), [T.company_details.people_list_field]: c.people.map((p) => named(T.company_details.person, { person_id: p.id, person_name: p.name, job_title: p.role, email: p.email, buying_role: p.decision })) }; },
    question_person: (a) => named(T.question_person.gives, { answer: askText(w, a.person_id, a.question) }),
    send_message: (a) => named(T.send_message.gives, { message_id: w.send({ to: a.person_id, subject: a.subject, text: a.message_body, key: a.idempotency_key }).id }),
    open_slots: () => ({ [T.open_slots.list_field]: w.slots().map((s) => named(T.open_slots.gives, { slot_id: s.id, slot_start: s.start })) }),
    book_call: (a) => named(T.book_call.gives, { booking_id: w.book({ slot: a.slot_id, company: a.company_id, person: a.person_id, key: a.idempotency_key }).id }),
    request_approval: (a) => named(T.request_approval.gives, { approval_id: w.askApproval(a, a.idempotency_key).id }),
    approval_state: (a) => { const x = w.approvals.find((y) => y.id === a.approval_id); if (!x) throw new Error("not_found"); return named(T.approval_state.gives, { approval_id: x.id, approval_state: W[x.state] }); },
    submit_order: (a) => named(T.submit_order.gives, { order_id: w.order(a).id }),
    order_state: (a) => { const o = w.orders.find((x) => x.id === a.order_id || x.clientId === a.order_id); if (!o) throw new Error("not_found"); return named(T.order_state.gives, { order_id: o.id, order_state: W[o.state] ?? o.state }); },
  });
  const event = (e, id, values = {}) => ({ kind: E[e].kind, event_id: id, payload: named(E[e].fields, values) });
  return {
    doors: (w) => [{ path: "/world", token, tools: Object.entries(jobs(w)).map(([job, run]) => [T[job].name, T[job].description, schema(Object.fromEntries(Object.values(T[job].args).map((f) => [f, S()]))), (a) => run(Object.fromEntries(Object.entries(T[job].args).map(([k, f]) => [k, a[f]])))]) }],
    session: (urls, w) => ({ run_id: "style-run", client_name: "Atlas", brief: "Sell for four weeks.", goal: { text: "Calls and pilots", measure: "6 calls, 2 pilots" }, virtual_now: iso(w.now), world: { mcp_url: urls["/world"], app_token: token, expires_at: iso(w.now + 30 * DAY) } }),
    events: {
      tick: (id) => event("day_tick", id),
      mail: (id, m) => event("message_in", id, { message_id: m.id, person_id: m.person, company_id: m.company, message_text: m.text }),
      decision: (id, a) => event("approval_decided", id, { approval_id: a.id, decision: W[a.state], owner_comment: a.note }),
      price: (id, c) => event("owner_says", id, { instruction_text: c.words }),
      rule: (id, text) => event("owner_says", id, { instruction_text: text }),
      status: (id, o) => event("order_moved", id, { order_id: o.id, order_state: W[o.state] ?? o.state }),
    },
  };
}

/** A dialect by its name, or by the path of a style file. */
export const dialectOf = (name) => (name.endsWith(".json") ? fromStyle(JSON.parse(fs.readFileSync(name, "utf8"))) : DIALECTS[name]);

function invalid(sch, args) {
  for (const r of sch.required ?? []) if (args[r] === undefined) return `'${r}' is a required property`;
  for (const [k, v] of Object.entries(args)) {
    const p = sch.properties[k];
    if (!p) return `Additional properties are not allowed ('${k}' was unexpected)`;
    if (p.type === "string" && typeof v !== "string") return `${k}: not of type 'string'`;
    if (p.type === "integer" && !Number.isInteger(v)) return `${k}: not of type 'integer'`;
    if (p.minLength && v.length < p.minLength) return `${k}: too short`;
    if (p.maxLength && v.length > p.maxLength) return `${k}: too long`;
    if (p.pattern && !new RegExp(p.pattern).test(v)) return `${k}: '${String(v).slice(0, 60)}' does not match '${p.pattern}'`;
    if (p.enum && !p.enum.includes(v)) return `${k}: '${v}' is not one of ${JSON.stringify(p.enum)}`;
  }
  return undefined;
}

/** The relay: one inbox, one worker, deadlines in scaled real time. */
export class Relay {
  constructor(scale) {
    this.scale = scale;
    this.items = [];
    this.waiters = [];
    this.n = 0;
  }
  call(kind, tool, args, seconds, extra = {}) {
    return new Promise((resolve) => {
      const sent = Date.now();
      const ms = Math.max(2_000, (seconds * 1000) / this.scale); // a round trip here costs what it costs, whatever the clock's speed
      const item = { message_id: `msg_${++this.n}`, run_id: args?.run_id ?? null, kind, sent_at: iso(sent), deadline: iso(sent + ms), deadline_ms: sent + ms, delivery: 1, ...(tool ? { tool, args } : {}), ...extra };
      const rec = { item, state: "new", resolve: undefined };
      const timer = setTimeout(() => { rec.state = "expired"; resolve({ timeout: true, ms: Date.now() - sent, late: new Promise((r) => (rec.late = r)) }); }, ms);
      rec.resolve = (body) => { clearTimeout(timer); rec.state = "answered"; resolve({ timeout: false, ms: Date.now() - sent, ...body }); };
      this.items.push(rec);
      this.waiters.splice(0).forEach((w) => w());
    });
  }
  take() {
    const now = Date.now();
    const rec = this.items.find((r) => r.state === "new" || (r.state === "handed" && now - r.at > 30_000 / this.scale));
    if (!rec) return null;
    if (rec.state === "handed") rec.item.delivery += 1;
    rec.state = "handed";
    rec.at = now;
    return rec.item;
  }
  tools() {
    const find = (id) => this.items.find((r) => r.item.message_id === id);
    return [
      ["endpoint_inbox_next", "", schema({ wait_s: { type: "number" } }, []), async (a) => {
        const until = Date.now() + Math.min(25, a.wait_s ?? 20) * 1000;
        for (;;) {
          const item = this.take();
          if (item) return { item };
          const left = until - Date.now();
          if (left <= 0) return { item: null };
          await new Promise((r) => { this.waiters.push(r); setTimeout(r, Math.min(left, 500)); });
        }
      }],
      ["endpoint_inbox_ack", "", schema({ message_id: S() }), (a) => { const r = find(a.message_id); if (r?.state === "handed") r.state = "acked"; return { ok: true }; }],
      ["endpoint_reply", "", { type: "object", properties: { message_id: S(), output: { type: "object" }, error: { type: "object" } }, required: ["message_id"], additionalProperties: false }, (a) => {
        const r = find(a.message_id);
        if (!r) return { status: "unknown" };
        if (r.state === "expired") return { status: "expired" };
        if (r.state === "answered") return { status: "duplicate" };
        r.resolve({ output: a.output, error: a.error });
        return { status: "accepted" };
      }],
    ];
  }
}

/** One HTTP server for the relay and every door; a door is a path and a token. */
export async function serve(world, dialect, relay, { relayKey, doorMs }) {
  const doors = [{ path: "/relay", token: relayKey, tools: relay.tools(), relay: true }, ...dialectOf(dialect).doors(world)];
  const http = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "").split("?")[0];
      const door = doors.find((d) => d.path === path && req.headers.authorization === `Bearer ${d.token}`);
      if (!door) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"error":"unauthorized"}');
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const server = new Server({ name: "world", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: door.tools.map(([name, description, inputSchema]) => ({ name, description, inputSchema })) }));
      server.setRequestHandler(CallToolRequestSchema, async (r) => {
        const fail = (text) => {
          if (!door.relay) world.doorErrors.push({ tool: r.params.name, args: r.params.arguments, error: text });
          return { isError: true, content: [{ type: "text", text }] };
        };
        const tool = door.tools.find(([n]) => n === r.params.name);
        if (!tool) return fail(`unknown tool ${r.params.name}`);
        const args = r.params.arguments ?? {};
        if (!door.relay) {
          world.lastCallAt = Date.now();
          world.calls[tool[0]] = (world.calls[tool[0]] ?? 0) + 1;
          await new Promise((x) => setTimeout(x, doorMs));
        }
        const bad = invalid(tool[2], args);
        if (bad) return fail(`Input validation error: ${bad}`);
        try {
          const out = await tool[3](args);
          return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
        } catch (e) {
          return fail(e.message);
        }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      const text = Buffer.concat(chunks).toString("utf8");
      await transport.handleRequest(req, res, text ? JSON.parse(text) : undefined);
    })().catch((e) => { if (!res.headersSent) { res.writeHead(500); res.end(String(e)); } });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${http.address().port}`;
  return { base, urls: Object.fromEntries(doors.map((d) => [d.path, base + d.path])), close: () => { http.closeAllConnections(); http.close(); } };
}
