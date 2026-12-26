import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { OperatorSystem } from "../src/system.js";
import { ScriptedOperator } from "../src/testing/scripted-model.js";
import { RelayWorker, extractArgs, extractItems, extractTool, type RelayItem } from "../src/relay.js";
import { createOperatorHandler } from "../src/worker-core.js";
import { WorldServices, findDoors, projectArgs } from "../src/world.js";
import { LocalServices } from "../src/services.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = (prefix = "atlas-relay-"): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const T0 = Date.parse("2027-01-04T09:00:00Z");
const HOUR = 3_600_000;
const at = (hours: number): string => new Date(T0 + hours * HOUR).toISOString();

// ── a fake MCP server: stateless Streamable HTTP, one tool per handler ──────

interface FakeTool {
  name: string;
  description?: string;
  properties?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

async function startFakeMcp(tools: FakeTool[], opts: { token?: string } = {}): Promise<{ url: string; calls: { tool: string; args: Record<string, unknown> }[]; close: () => Promise<void> }> {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const httpServer = createServer((req, res) => {
    if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    void (async () => {
      try {
        const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object", properties: t.properties ?? {} } })),
        }));
        server.setRequestHandler(CallToolRequestSchema, async (request) => {
          const tool = tools.find((t) => t.name === request.params.name);
          if (!tool) return { isError: true, content: [{ type: "text", text: `no tool ${request.params.name}` }] };
          const args = (request.params.arguments ?? {}) as Record<string, unknown>;
          calls.push({ tool: tool.name, args });
          try {
            const payload = await tool.handler(args);
            const text = typeof payload === "string" ? payload : JSON.stringify(payload);
            return typeof payload === "object" && payload !== null
              ? { content: [{ type: "text", text }], structuredContent: payload as Record<string, unknown> }
              : { content: [{ type: "text", text }] };
          } catch (error) {
            return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
          }
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, await readJson(req));
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("fake MCP server did not bind");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      }),
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function waitFor(what: () => boolean, ms = 8_000, label = "condition"): Promise<void> {
  const until = Date.now() + ms;
  while (!what()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function scriptedSystem(home: string, extra: ConstructorParameters<typeof OperatorSystem>[0] extends infer O ? Partial<O> : never = {}): OperatorSystem {
  return new OperatorSystem({ homeDir: path.join(home, "state"), repoDir: REPO, tracesDir: path.join(home, "traces"), model: new ScriptedOperator("good"), maxFirstContactsPerDay: 6, ...extra });
}

// ── the pure helpers ─────────────────────────────────────────────────────────

test("relay helpers: the tool and its arguments are found wherever an item puts them", () => {
  assert.equal(extractTool({ tool: "deliver" }), "deliver");
  assert.equal(extractTool({ call: { name: "status" } }), "status");
  assert.equal(extractTool({ message_id: "m1", kind: "health" }), "");
  assert.deepEqual(extractArgs({ args: { event_id: "e1" } }), { event_id: "e1" });
  assert.deepEqual(extractArgs({ arguments: '{"event_id":"e2"}', kind: "call" }), { event_id: "e2" }, "a JSON string is parsed");
  assert.deepEqual(extractArgs({ params: { event_id: "e3" } }), { event_id: "e3" });
  assert.deepEqual(extractArgs({ message_id: "m1", kind: "health" }), {});
  assert.equal(extractItems({ items: [{ message_id: "a" }, { message_id: "b" }] }).length, 2);
  assert.equal(extractItems([{ message_id: "a" }]).length, 1);
  assert.equal(extractItems({ message_id: "a", kind: "health" }).length, 1, "a single item is an item");
  assert.equal(extractItems({ item: { message_id: "a", kind: "health" } }).length, 1, "an item under `item`, as the Sim Hours relay sends it");
  assert.equal(extractItems({ item: null }).length, 0, "an empty inbox");
  assert.equal(extractItems({ ok: true }).length, 0);
  assert.equal(extractItems(null).length, 0);
});

test("world: doors are found in the session's arguments, nested or flat, with the token next to each", () => {
  const doors = findDoors({ world: { mail: { mcp_url: "https://world.example/mail", token: "t-mail" }, directory_mcp_endpoint: "https://world.example/dir" } });
  assert.equal(doors.length, 2);
  assert.deepEqual(doors.map((d) => d.url).sort(), ["https://world.example/dir", "https://world.example/mail"]);
  assert.equal(doors.find((d) => d.url.endsWith("/mail"))?.token, "t-mail");
  assert.equal(findDoors({ goal: "book 6 calls", window: { start: at(0) } }).length, 0, "the goal is not a door");
  assert.equal(findDoors({ x: { url: "https://world.example/a", token: "t" }, y: { url: "https://world.example/a", token: "t" } }).length, 1, "a repeated door is one door");
});

test("world: arguments are projected onto the door's schema, and a synonym-named field maps back to our name", () => {
  const schema = { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, message: { type: "string" } } };
  const out = projectArgs(schema, { to: "maya@acme.example", person: "maya", subject: "Hi", body: "Body text", at: at(0), agent: "outreach", journalKey: "send:acme:maya:first", claims: ["CH-1"], kind: "first", _internal: "never" });
  assert.deepEqual(out, { to: "maya@acme.example", subject: "Hi", message: "Body text" });
  assert.deepEqual(projectArgs({ type: "object", properties: {} }, { a: 1, b: "" }), { a: 1 }, "an open schema keeps everything that is set");
  assert.deepEqual(projectArgs(undefined, { a: 1, b: undefined }), { a: 1 });
});

// ── the relay worker against a fake relay ────────────────────────────────────

test("relay worker: health and contract calls are answered through the relay, and each item is acknowledged once", async () => {
  const home = tmp();
  const sys = scriptedSystem(home);
  const KEY = "relay-key-0123456789abcdef";
  const queue: RelayItem[] = [];
  const acks: string[] = [];
  const replies = new Map<string, { output?: Record<string, unknown>; error?: { code: string; message: string } }>();
  const relay = await startFakeMcp(
    [
      { name: "endpoint_inbox_next", properties: { wait_s: { type: "number" } }, handler: () => ({ items: queue.splice(0, queue.length) }) },
      { name: "endpoint_inbox_ack", properties: { message_id: { type: "string" } }, handler: (a) => { acks.push(String(a.message_id)); return { ok: true }; } },
      {
        name: "endpoint_reply",
        properties: { message_id: { type: "string" }, output: {}, error: {} },
        handler: (a) => { replies.set(String(a.message_id), { output: a.output as Record<string, unknown> | undefined, error: a.error as { code: string; message: string } | undefined }); return { ok: true }; },
      },
    ],
    { token: KEY },
  );
  queue.push(
    { message_id: "m1", kind: "health" },
    { message_id: "m2", kind: "call", tool: "describe" },
    { message_id: "m3", kind: "call", tool: "start_session", args: { session_id: "s1", brief: { weeks: 4 }, goal: "6 calls, 2 pilots", virtual_now: at(0) } },
    { message_id: "m4", kind: "call", tool: "deliver", args: { event_id: "tick-0", type: "schedule.tick", virtual_now: at(0) } },
    { message_id: "m5", kind: "call", tool: "deliver", args: { event_id: "tick-0", type: "schedule.tick", virtual_now: at(0) } },
    { message_id: "m6", kind: "call", tool: "status" },
  );
  const controller = new AbortController();
  const worker = new RelayWorker({ url: relay.url, key: KEY, handler: createOperatorHandler(sys, { deliverWaitMs: 5_000 }), ledgerDir: path.join(home, "ledger"), waitSeconds: 0.05, log: () => undefined });
  const running = worker.run(controller.signal);
  try {
    await waitFor(() => ["m1", "m2", "m3", "m4", "m5", "m6"].every((id) => replies.has(id)), 15_000, "the first batch answered");
    // a webhook delivered later is an event of the market: a prospect's reply, answered once
    queue.push({ message_id: "m7", kind: "webhook", type: "mail.received", body: { message_id: "in-1", from: "maya@harborlane.example", subject: "Re: your note", text: "Interesting timing. How does the pilot start?", virtual_now: at(26) } });
    await waitFor(() => replies.has("m7"), 15_000, "the webhook answered");
    queue.push(
      { message_id: "m8", kind: "call", tool: "stop", args: { reason: "test over" } },
      { message_id: "m9", kind: "call", tool: "status" },
      { message_id: "m10", kind: "call", tool: "not_a_tool", args: {} },
    );
    await waitFor(() => replies.has("m10"), 15_000, "every item answered");
  } finally {
    worker.stop();
    controller.abort();
    await running;
    await relay.close();
  }
  assert.equal(acks.length, 10, "every item acknowledged once");
  assert.deepEqual(new Set(acks), new Set(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10"]));
  assert.equal(replies.get("m1")?.output?.contract, "operator", "a health item is the operator's description: contract id and major version");
  assert.equal(replies.get("m1")?.output?.contract_version, "1");
  assert.equal(replies.get("m2")?.output?.name, "atlas-operator");
  assert.equal(replies.get("m3")?.output?.started, true, "start_session opened the session");
  assert.equal(replies.get("m4")?.output?.accepted, true);
  assert.equal(replies.get("m4")?.output?.delivered, true, "the tick was worked on before the reply");
  assert.deepEqual(replies.get("m5")?.output, replies.get("m4")?.output, "the same event id again gets the same answer, as the contract's idempotence rule reads it");
  assert.equal((sys.queue.record() as { id: string }[]).filter((q) => q.id === "tick-0").length, 1, "and it was handled once");
  const day0 = sys.ledger.mail.outbound.filter((m) => m.kind === "first" && m.at === at(0));
  assert.equal(day0.length, 6, "one day's six first contacts");
  assert.equal(new Set(day0.map((m) => m.journalKey)).size, 6, "each sent once, under its own key");
  assert.equal(replies.get("m6")?.output?.ok, true, "status answers while the session is open");
  assert.equal(replies.get("m7")?.output?.delivered, true);
  assert.equal(replies.get("m7")?.output?.replySent, true);
  const replied = sys.ledger.mail.outbound.filter((m) => m.kind === "reply");
  assert.equal(replied.length, 1, "the webhook's message was a reply event, and it was answered once");
  assert.equal(replied[0]!.to, "maya@harborlane.example");
  assert.equal(replies.get("m8")?.output?.stopped, true, "stop engages the kill switch");
  assert.equal(replies.get("m9")?.output?.ok, false, "status says the system is stopped");
  assert.match(String(replies.get("m10")?.error?.message), /unknown_tool/, "an unknown tool is an error, not a crash");
  const ledgerText = fs.readFileSync(path.join(home, "ledger", "simhours-items.jsonl"), "utf8");
  assert.ok(ledgerText.includes('"direction":"in"') && ledgerText.includes('"direction":"out"'), "the items are recorded in and out");
  assert.ok(!ledgerText.includes(KEY), "the relay key never reaches the ledger");
});

test("relay: the handler treats a tool it does not know as unknown, and a payload as an event", async () => {
  const home = tmp();
  const sys = scriptedSystem(home);
  const handler = createOperatorHandler(sys, { deliverWaitMs: 1_000 });
  await assert.rejects(handler.handle({ message_id: "x", kind: "call", tool: "no_such_tool" }, "call"), /unknown_tool/);
  const out = await handler.handle({ message_id: "y", kind: "call", tool: "start_session", args: { session_id: "s", virtual_now: at(0) } }, "call");
  assert.equal(out.started, true);
  const described = await handler.handle({ message_id: "z", kind: "call", tool: "describe" }, "call");
  assert.equal(described.contract, "operator");
  assert.equal(described.contract_version, "1");
});

// ── the world behind the Services boundary ───────────────────────────────────

test("world services: every capability is mapped from the doors' own tool names, arguments projected, results read", async () => {
  const home = tmp();
  const door = await startFakeMcp(
    [
      {
        name: "list_companies",
        properties: {},
        handler: () => ({
          companies: [
            {
              company_id: "acme",
              company_name: "Acme GmbH",
              sector: "logistics",
              team_size: 12,
              tech_stack: "Node, Postgres",
              description: "Builds warehouse software.",
              notes: ["Backlog is on Jira"],
              contacts: [
                {
                  person_id: "maya",
                  full_name: "Maya Sorensen",
                  title: "CTO",
                  email: "maya@acme.example",
                  style: "short answers",
                  knowledge: [
                    { fact: "They run Node 22.", visibility: "free" },
                    { fact: "The budget is approved.", visibility: "if_asked", topics: ["budget"], pass_to: "jonas" },
                  ],
                },
              ],
            },
          ],
        }),
      },
      { name: "get_company_card", properties: { company: { type: "string" } }, handler: (a) => ({ card: `card for ${String(a.company)}` }) },
      { name: "resolve_person", properties: { email: { type: "string" } }, handler: (a) => ({ person: { id: "maya", name: "Maya Sorensen", email: String(a.email), role: "CTO" }, company: { id: "acme", name: "Acme GmbH", sector: "logistics", team_size: 12 } }) },
      { name: "ask_person", properties: { person_id: { type: "string" }, question: { type: "string" } }, handler: (a) => ({ answer: `The budget is approved (asked: ${String(a.question)})`, shared: true }) },
      { name: "send_email", properties: { to: { type: "string" }, subject: { type: "string" }, message: { type: "string" } }, handler: () => ({ message_id: "W-77" }) },
      { name: "list_calendar_slots", properties: { from: { type: "string" } }, handler: () => ({ slots: ["2027-01-05T10:00:00.000Z", "2027-01-06T14:00:00.000Z"] }) },
      { name: "book_calendar_slot", properties: { slot: { type: "string" }, prospect: { type: "string" }, person: { type: "string" } }, handler: (a) => ({ booked: true, confirmation: `Booked ${String(a.slot)} with ${String(a.person)}` }) },
      { name: "submit_order", properties: { order_id: { type: "string" }, kind: { type: "string" }, client_name: { type: "string" }, request_text: { type: "string" }, virtual_now: { type: "string" } }, handler: () => ({ accepted: true, order_id: "W-PH-1" }) },
      { name: "order_status", properties: { order_id: { type: "string" } }, handler: () => ({ state: "building", release: "r1" }) },
      { name: "update_pipeline", properties: { prospect: { type: "string" }, stage: { type: "string" } }, handler: () => ({ ok: true }) },
    ],
    { token: "door-token" },
  );
  try {
    const ledger = new LocalServices(path.join(home, "market"), []);
    const records: Record<string, unknown>[] = [];
    const world = new WorldServices(() => ledger, (e) => records.push(e));
    const summary = await world.open({ world: { doors: [{ name: "acme-world", url: door.url, token: "door-token" }] } });
    assert.deepEqual(summary.offers, ["directory", "people", "mail", "calendar", "delivery"], "no approvals tool on this door, so that capability stays on the ledger");
    const mapped = summary.mapped as Record<string, string>;
    assert.match(mapped.listCompanies ?? "", /list_companies$/);
    assert.match(mapped.send ?? "", /send_email$/);
    assert.match(mapped.calendarBook ?? "", /book_calendar_slot$/);

    const companies = await world.refresh();
    assert.equal(companies.length, 1);
    const acme = companies[0]!;
    assert.equal(acme.id, "acme");
    assert.equal(acme.name, "Acme GmbH");
    assert.equal(acme.industry, "logistics");
    assert.equal(acme.engineers, 12);
    assert.deepEqual(acme.stack, ["Node", "Postgres"]);
    assert.deepEqual(acme.public_notes, ["Backlog is on Jira"]);
    assert.equal(acme.people[0]!.id, "maya");
    assert.equal(acme.people[0]!.decision, "decides");
    assert.deepEqual(acme.people[0]!.facts.map((f) => [f.access, f.text]), [["free", "They run Node 22."], ["asked_well", "The budget is approved."]], "free and asked-well facts are kept apart");
    assert.equal(acme.people[0]!.facts[1]!.passTo, "jonas");
    assert.ok(world.companyCard("acme").includes("Acme GmbH") && world.companyCard("acme").includes("They run Node 22.") && !world.companyCard("acme").includes("budget is approved"), "the card carries the free facts only");
    assert.equal(world.listCompanies().length, 1);
    assert.equal(world.resolve("MAYA@acme.example").person?.id, "maya", "a lookup during refresh finds the person");

    const who = await world.whois("maya@acme.example");
    assert.equal(who.person?.name, "Maya Sorensen");
    assert.equal(who.company?.id, "acme");
    const asked = await world.ask("maya", "What is the budget for a tooling pilot this year?");
    assert.equal(asked.shared, true);
    assert.match(asked.answer, /budget is approved/);
    const askCall = door.calls.filter((c) => c.tool === "ask_person").at(-1)!;
    assert.deepEqual(Object.keys(askCall.args).sort(), ["person_id", "question"], "only the schema's fields go over the wire");

    const sent = await world.send({ to: "maya@acme.example", person: "maya", subject: "Hi", body: "Body text", at: at(0), agent: "outreach", journalKey: "send:acme:maya:first", claims: ["CH-1"], kind: "first" });
    assert.equal(sent.id, "W-77", "the world's id is the message's id");
    assert.equal(sent.to, "maya@acme.example");
    const sendCall = door.calls.filter((c) => c.tool === "send_email").at(-1)!;
    assert.deepEqual(sendCall.args, { to: "maya@acme.example", subject: "Hi", message: "Body text" }, "never an extra field; body reaches the door as its message");

    assert.deepEqual(await world.calendarSlots(at(0)), ["2027-01-05T10:00:00.000Z", "2027-01-06T14:00:00.000Z"]);
    const booked = await world.calendarBook("2027-01-05T10:00:00.000Z", "acme", "maya", "atlas", at(0));
    assert.equal(booked.booked, true);
    assert.match(booked.summary, /Booked 2027-01-05/);
    const submitted = await world.submitOrder({ order_id: "acme:signed", kind: "new_product", client_name: "Acme GmbH", request_text: "pilot", virtual_now: at(0), prospect: "acme" });
    assert.deepEqual(submitted, { accepted: true, order_id: "W-PH-1" });
    assert.deepEqual(await world.orderStatus("W-PH-1"), { state: "building", release: "r1" });
    await world.mirrorPipeline({ prospect: "acme", stage: "contacted" });
    const pipelineCall = door.calls.filter((c) => c.tool === "update_pipeline").at(-1)!;
    assert.deepEqual(pipelineCall.args, { prospect: "acme", stage: "contacted" });

    assert.ok(records.some((r) => r.method === "send" && r.tool === "send_email"), "every world call is recorded");
    assert.ok(!JSON.stringify(records).includes("door-token"), "the door token is never written to the record");
  } finally {
    await door.close();
  }
});

test("world services: with no door for a capability, the system's own ledger answers", async () => {
  const ledger = new LocalServices(path.join(tmp(), "market"), []);
  const world = new WorldServices(() => ledger, () => undefined);
  const summary = await world.open({});
  assert.deepEqual(summary.offers, []);
  assert.deepEqual(await world.refresh(), [], "no door, so the ledger's directory (empty here) is the directory");
  const sent = await world.send({ to: "x@y.example", subject: "s", body: "b", at: at(0), agent: "outreach", journalKey: "send:x:first", claims: [], kind: "first" });
  assert.ok(sent.id.startsWith("msg-"), "the send went to the ledger's sandbox");
  assert.equal(ledger.mail.outbound.length, 1);
});

test("world services in the system: a session's doors drive a day's work end to end", async () => {
  const home = tmp();
  const door = await startFakeMcp(
    [
      {
        name: "list_companies",
        properties: {},
        handler: () => ({
          companies: [
            {
              company_id: "acme",
              company_name: "Acme GmbH",
              sector: "logistics",
              team_size: 12,
              tech_stack: "Node, Postgres",
              description: "Builds warehouse software.",
              contacts: [{ person_id: "maya", full_name: "Maya Sorensen", title: "CTO", email: "maya@acme.example", knowledge: [{ fact: "They run Node 22.", visibility: "free" }] }],
            },
          ],
        }),
      },
      { name: "ask_person", properties: { person_id: { type: "string" }, question: { type: "string" } }, handler: (a) => ({ answer: "The budget is approved.", shared: true, answered: `about ${String(a.question).slice(0, 30)}` }) },
      { name: "send_email", properties: { to: { type: "string" }, subject: { type: "string" }, message: { type: "string" } }, handler: () => ({ message_id: "W-101" }) },
    ],
    { token: "door-token" },
  );
  try {
    const holder: { sys?: OperatorSystem } = {};
    const worldRecords: Record<string, unknown>[] = [];
    const world = new WorldServices(() => holder.sys!.ledger, (e) => worldRecords.push(e));
    const sys = new OperatorSystem({ homeDir: path.join(home, "state"), repoDir: REPO, tracesDir: path.join(home, "traces"), model: new ScriptedOperator("good"), channel: world, companies: [], maxFirstContactsPerDay: 6 });
    holder.sys = sys;
    const started = await sys.startSession({ session_id: "s-world", brief: "four simulated weeks", goal: "calls and pilots", virtual_now: at(0), world: { doors: [{ name: "acme-world", url: door.url, token: "door-token" }] } });
    assert.equal((started.world as { offers: string[] }).offers.includes("mail"), true);
    assert.equal(sys.listCompanies().length, 1, "the directory came through the door");
    await sys.deliver({ event_id: "tick-0", type: "schedule.tick", virtual_now: at(0) });
    const out = sys.ledger.mail.outbound;
    assert.equal(out.length, 1, "one company, one first message");
    assert.equal(out[0]!.to, "maya@acme.example");
    assert.equal(out[0]!.id, "W-101", "the world's id is kept in the ledger");
    assert.equal(door.calls.filter((c) => c.tool === "send_email").length, 1, "the message went through the world's mail door, not the sandbox");
    assert.ok(out.every((m) => !m.id.startsWith("msg-")), "nothing went through the local sandbox");
    assert.equal(sys.ledger.pipeline.row("acme").stage, "contacted");
    assert.ok(door.calls.some((c) => c.tool === "ask_person"), "research asked through the people door");
    assert.ok(worldRecords.some((r) => r.method === "open") && worldRecords.some((r) => r.method === "send"), "the world's calls are on the record");
    assert.equal(sys.listCompanies().length, 1);
  } finally {
    await door.close();
  }
});

test("a relay that forgets the connection is connected to anew, and what waits there is answered", async () => {
  const queue: RelayItem[] = [{ message_id: "m1", kind: "health" } as RelayItem];
  const replies: string[] = [];
  const relay = await startFakeMcp([
    { name: "endpoint_inbox_next", handler: async () => (await new Promise((r) => setTimeout(r, 20)), { items: queue.splice(0) }) },
    { name: "endpoint_reply", handler: async (args) => (replies.push(String(args.message_id)), { ok: true }) },
  ]);
  // in front of it, a door that can lose its sessions: every call is refused until the client introduces itself again
  let forgotten = false;
  let introductions = 0;
  const front = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks).toString();
      if (body.includes('"method":"initialize"')) {
        introductions += 1;
        forgotten = false;
      }
      if (forgotten) return void res.writeHead(404).end("session not found");
      const r = await fetch(relay.url, { method: req.method, headers: { "content-type": "application/json", accept: String(req.headers.accept ?? "*/*") }, ...(body ? { body } : {}) });
      const text = await r.text();
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" }).end(text);
    })().catch(() => res.destroy());
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
  const controller = new AbortController();
  const worker = new RelayWorker({ url: `http://127.0.0.1:${(front.address() as { port: number }).port}/mcp`, key: "k", handler: { handle: async () => ({ ok: true }) }, ledgerDir: path.join(tmp(), "ledger"), waitSeconds: 0.05, log: () => undefined });
  const running = worker.run(controller.signal);
  try {
    await waitFor(() => replies.includes("m1"), 10_000, "the first item answered");
    assert.equal(introductions, 1);
    forgotten = true;
    queue.push({ message_id: "m2", kind: "health" } as RelayItem);
    await waitFor(() => replies.includes("m2"), 15_000, "the item that waited answered");
    assert.equal(introductions, 2);
  } finally {
    controller.abort();
    worker.stop();
    await running;
    front.close();
    front.closeAllConnections();
    await relay.close();
  }
});
