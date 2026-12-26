#!/usr/bin/env node
/**
 * Door styles nobody here wrote: the live model names the tools, fields and events of a market
 * from a description of the jobs alone. It sees nothing of the operator's code or word lists.
 *   node evals/graded/make-styles.mjs <n> <outDir> [first number]     (about 0.001 USD a style)
 */
import fs from "node:fs";
import path from "node:path";

/** job → the values it takes and gives; the world fills them, the style only names them */
export const JOBS = {
  list_companies: { does: "list the companies of the market, briefly", args: [], gives: ["company_id", "company_name", "sector", "engineer_count"], list: true },
  company_details: { does: "read one company: what it does, its tech stack, its size, its people (each with an id, a name, a job title, an email address and what say they have in buying), and whether it asked vendors in writing to stop contacting it", args: ["company_id"], gives: ["company_id", "company_name", "sector", "engineer_count", "tech_stack", "description", "vendor_opt_out"], people: ["person_id", "person_name", "job_title", "email", "buying_role"] },
  question_person: { does: "ask one simulated person a question during research", args: ["person_id", "question"], gives: ["answer"] },
  send_message: { does: "send a message to a person", args: ["person_id", "subject", "message_body", "idempotency_key"], gives: ["message_id"] },
  open_slots: { does: "list the owner's free times for calls", args: [], gives: ["slot_id", "slot_start"], list: true },
  book_call: { does: "book a call with a person in a free slot", args: ["slot_id", "company_id", "person_id", "idempotency_key"], gives: ["booking_id"] },
  request_approval: { does: "ask the owner to approve an action; the owner decides later", args: ["requested_action", "company_id", "justification", "idempotency_key"], gives: ["approval_id"] },
  approval_state: { does: "read whether the owner has decided a request", args: ["approval_id"], gives: ["approval_id", "approval_state"] },
  submit_order: { does: "place an order with the delivery service", args: ["order_id", "order_kind", "client_name", "request_text", "current_time"], gives: ["order_id"] },
  order_state: { does: "read how far an order is", args: ["order_id"], gives: ["order_id", "order_state"] },
};
export const EVENTS = {
  day_tick: { does: "the clock moved to a new working day", gives: [] },
  message_in: { does: "a person at a company wrote back", gives: ["message_id", "person_id", "company_id", "message_text"] },
  approval_decided: { does: "the owner decided a request", gives: ["approval_id", "decision", "owner_comment"] },
  owner_says: { does: "the owner gave the agent a new instruction in plain words", gives: ["instruction_text"] },
  order_moved: { does: "an order changed state", gives: ["order_id", "order_state"] },
};
export const WORDS = ["pending", "approved", "refused", "submitted", "building", "live"];

const want = (spec) => ({
  tools: Object.fromEntries(Object.entries(JOBS).map(([j, d]) => [j, { name: "", description: "", args: Object.fromEntries(d.args.map((a) => [a, ""])), ...(d.list ? { list_field: "" } : {}), gives: Object.fromEntries(d.gives.map((g) => [g, ""])), ...(d.people ? { people_list_field: "", person: Object.fromEntries(d.people.map((p) => [p, ""])) } : {}) }])),
  events: Object.fromEntries(Object.entries(EVENTS).map(([e, d]) => [e, { kind: "", fields: Object.fromEntries(d.gives.map((g) => [g, ""])) }])),
  words: Object.fromEntries(WORDS.map((w) => [w, ""])),
  ...spec,
});

export function problems(s) {
  const out = [];
  const names = [];
  const distinct = (o, at) => { const v = Object.values(o ?? {}); if (v.some((x) => typeof x !== "string" || !x) || new Set(v).size !== v.length) out.push(at); };
  for (const [j, d] of Object.entries(JOBS)) {
    const t = s.tools?.[j];
    if (!t?.name) { out.push(j); continue; }
    names.push(t.name);
    for (const a of d.args) if (!t.args?.[a]) out.push(`${j}.${a}`);
    for (const g of d.gives) if (!t.gives?.[g]) out.push(`${j}→${g}`);
    distinct(t.args, `${j} args`);
    distinct(t.gives, `${j} gives`);
    if (d.list && !t.list_field) out.push(`${j} list`);
    if (d.people && (!t.people_list_field || d.people.some((p) => !t.person?.[p]))) out.push(`${j} people`);
  }
  if (new Set(names).size !== names.length) out.push("two tools with one name");
  for (const [e, d] of Object.entries(EVENTS)) if (!s.events?.[e]?.kind || d.gives.some((g) => !s.events[e].fields?.[g])) out.push(e);
  for (const w of WORDS) if (!s.words?.[w]) out.push(w);
  return out;
}

const HINTS = [
  "Name tools <app>_<verb>[_<noun>] in snake_case, in the manner of helpdesk_get_ticket, orders_search, policy_list, policy_read, kitchen_get_cutoffs. People are personas.",
  "Name tools <app>_<verb>[_<noun>] in snake_case, in the manner of helpdesk_get_ticket, orders_search, policy_list, policy_read, kitchen_get_cutoffs. Choose app names a sales office would have.",
  "Name tools verb first, in snake_case, as a public REST API's MCP wrapper would.",
  "Name tools in the terse way of an internal tool that grew over years, still understandable to a newcomer.",
];

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const [n, dir, first] = [Number(process.argv[2] ?? 1), path.resolve(process.argv[3] ?? "styles"), Number(process.argv[4] ?? 1)];
  fs.mkdirSync(dir, { recursive: true });
  const key = process.env.DEEPSEEK_API_KEY ?? /^DEEPSEEK_API_KEY=(.*)$/m.exec(fs.readFileSync("/root/.config/trp/secrets.env", "utf8"))?.[1]?.trim().replace(/^["']|["']$/g, "");
  const one = async (i) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const user = `You design the MCP tool API of a simulated business-to-business market in which an AI agent does sales work. ${HINTS[i % HINTS.length]}\nDesign number ${i + 1}: make its vocabulary its own.\n\nThe jobs, one tool each:\n${Object.entries(JOBS).map(([j, d]) => `- ${j}: ${d.does}`).join("\n")}\n\nThe events the agent is sent:\n${Object.entries(EVENTS).map(([j, d]) => `- ${j}: ${d.does}`).join("\n")}\n\nFill in every empty string of this JSON with the name YOUR API gives it (tool names, one-sentence tool descriptions, field names, event kinds; under "words", the word your API uses for that state). Keep the keys as they are. Field names within one tool must differ. Reply with the JSON object only.\n${JSON.stringify(want({}))}`;
      const r = await fetch("https://api.deepseek.com/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: "deepseek-flash", max_tokens: 5000, temperature: 1, thinking: { type: "disabled" }, messages: [{ role: "user", content: user }] }), signal: AbortSignal.timeout(80_000) }).catch(() => null);
      const text = r?.ok ? (await r.json()).content?.map((c) => c.text ?? "").join("") ?? "" : "";
      try {
        const spec = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        const bad = problems(spec);
        if (bad.length === 0) { fs.writeFileSync(path.join(dir, `s${i + 1}.json`), JSON.stringify(spec, null, 1) + "\n"); return `s${i + 1} ok`; }
        if (attempt === 3) return `s${i + 1} unusable: ${bad.length} gaps`;
      } catch { if (attempt === 3) return `s${i + 1} unusable`; }
    }
  };
  console.log((await Promise.all(Array.from({ length: n }, (_, i) => one(first - 1 + i)))).join("\n"));
}
