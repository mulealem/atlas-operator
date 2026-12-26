import { asRecord, extractArgs, extractTool, type RelayItem } from "./relay.js";
import { problem } from "./debug-log.js";

/** What the contract is answered by: the general system (system.ts) or the one for a Sim Hours market (market-operator.ts). */
export interface Operator {
  describe(): Record<string, unknown>;
  startSession(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  deliver(raw: Record<string, unknown>, opts?: { until?: "handled" | "swept" }): Promise<Record<string, unknown>>;
  status(): Promise<Record<string, unknown>>;
  stop(): Promise<Record<string, unknown>>;
}

/**
 * What the worker does with one item of the relay's inbox — the operator
 * contract: describe, start_session, deliver, status, stop. Kept apart from
 * the process wiring (runtime.ts, worker.ts) so a test can drive it against a
 * fake relay and fake doors.
 *
 * An answer to `deliver` is the event's final outcome on the market's books:
 * a "deferred" is never asked about again. So the answer waits for the event's
 * own handling as long as the item's deadline allows, and says "deferred" only
 * when that runs out first.
 */

export interface OperatorHandler {
  handle(item: RelayItem, kind: string): Promise<Record<string, unknown>>;
}

/** Whoever holds the sessions: one system for a test, one per run in the worker (runtime.ts). */
export interface OperatorHost {
  /** the system an item is for: its run's, or the current one */
  /** The one a message is for. `webhook`: news from the market, which has no caller to name a run. */
  system(runId?: string, webhook?: boolean): Operator;
  start(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  stop(runId?: string): Promise<Record<string, unknown>>;
}

export interface HandlerOptions {
  /** at most this long a `deliver` answer waits for the handling; the item's own deadline when left out */
  deliverWaitMs?: number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

/** How long an answer to this item may take: up to its deadline, less a margin for the way back. */
export function answerWithin(item: RelayItem, fallbackMs: number, now = Date.now()): number {
  const sent = Date.parse(String(item.sent_at ?? ""));
  const due = typeof item.deadline_ms === "number" ? item.deadline_ms : Date.parse(String(item.deadline ?? ""));
  if (Number.isNaN(due)) return fallbackMs;
  const whole = Number.isNaN(sent) ? due - now : due - sent;
  // Clocks may disagree: when the item seems to come from the future or to be long dead, its length is what counts.
  const left = Number.isNaN(sent) || (now >= sent && now < due) ? due - now : whole;
  return Math.max(0, left - Math.min(8_000, whole * 0.15));
}

const asHost = (sys: Operator): OperatorHost => ({ system: () => sys, start: (args) => sys.startSession(args), stop: () => sys.stop() });

export function createOperatorHandler(target: Operator | OperatorHost, opts: HandlerOptions = {}): OperatorHandler {
  const host: OperatorHost = "system" in target ? target : asHost(target);
  const log = opts.log ?? (() => undefined);
  /** the session being opened: events wait for its doors */
  let opening: Promise<unknown> = Promise.resolve();

  /** The answer to an event id: a repeated delivery gets the same answer, as the contract's idempotence rule reads it. */
  const firstAnswers = new WeakMap<Operator, Map<string, Promise<Record<string, unknown>>>>();

  const isWebhook = (item: RelayItem): boolean => /webhook|event/i.test(String(item.kind ?? item.item_kind ?? ""));
  const runOf = (item: RelayItem, args: Record<string, unknown> = {}): string | undefined => {
    const id = item.run_id ?? args.run_id ?? args.session_id;
    return typeof id === "string" && id ? id : undefined;
  };
  const after = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());

  /** An event: claimed at once and handled in order; the answer waits for that within the item's deadline. */
  async function deliverWithin(item: RelayItem, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const waitMs = Math.min(opts.deliverWaitMs ?? Number.POSITIVE_INFINITY, answerWithin(item, 25_000));
    const eventId = String(raw.event_id ?? raw.eventId ?? raw.id ?? "");
    const deferred = { ok: true, accepted: true, status: "deferred", event_id: eventId, duplicate: false, queued: true, note: "claimed and durable; it is handled in arrival order" };
    const ready = opening.then(() => true);
    const late = after(waitMs, deferred);
    if (!(await Promise.race([ready, late.then(() => false)]))) {
      void ready.then(() => host.system(runOf(item, raw), isWebhook(item)).deliver(raw, { until: "handled" }));
      return deferred;
    }
    const sys = host.system(runOf(item, raw), isWebhook(item));
    const answers = firstAnswers.get(sys) ?? new Map<string, Promise<Record<string, unknown>>>();
    firstAnswers.set(sys, answers);
    if (eventId && answers.has(eventId)) return answers.get(eventId)!;
    const work = (async (): Promise<Record<string, unknown>> => {
      const handling = sys.deliver(raw, { until: "handled" }).catch((error: unknown) => {
        problem("deliver_failed", error, { event_id: eventId });
        return { ok: false, accepted: false, status: "rejected", error: (error instanceof Error ? error.message : String(error)).slice(0, 400) };
      });
      const first: Record<string, unknown> = await Promise.race([handling, late]);
      if ("queued" in first) void handling.then((r: Record<string, unknown>) => log("event_handled_late", { result: r }));
      return first;
    })();
    if (eventId) answers.set(eventId, work);
    return work;
  }

  /** Opens the session. Doors that are slow to answer do not cost the start its deadline: they go on opening, and events wait for them. */
  async function start(item: RelayItem, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const starting = host.start(args);
    opening = starting.catch((error: unknown) => log("start_session_error", { error: error instanceof Error ? error.message : String(error) }));
    const soon = after(answerWithin(item, 60_000), undefined);
    const first = await Promise.race([starting, soon]);
    if (first) return first;
    log("start_session_late", {});
    return { started: true, accepted: true, ok: true, session_id: String(args.session_id ?? args.sessionId ?? args.run_id ?? ""), note: "the session is open; its doors are still being read, and events wait for them" };
  }

  /** A webhook item is an event like any other, once its body is unwrapped. Its own id tells a repeat from a new one, the relay's does not. */
  function webhookEvent(item: RelayItem): Record<string, unknown> {
    const body = asRecord(item.body ?? item.data ?? item.payload) ?? {};
    const inner = asRecord(body.data) ?? {};
    const id = item.webhook_id ?? body.webhook_id ?? body.event_id ?? body.id ?? item.id ?? item.message_id;
    return { type: String(item.type ?? item.event_type ?? body.type ?? "webhook"), ...body, ...inner, event_id: String(id ?? "") };
  }

  async function probe(item: RelayItem): Promise<Record<string, unknown>> {
    const request = typeof item.request === "object" && item.request ? (item.request as Record<string, unknown>) : {};
    const target = [item.url, item.endpoint_url, request.url].find((v): v is string => typeof v === "string" && /^https?:\/\//.test(v));
    if (!target) return { ok: true, ...host.system().describe() };
    try {
      const response = await fetch(target, { signal: AbortSignal.timeout(5_000) });
      return { ok: response.ok, status: response.status };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    async handle(item, kind): Promise<Record<string, unknown>> {
      const tool = extractTool(item).toLowerCase().replace(/-/g, "_");
      const args = extractArgs(item);
      if (kind === "health" || tool === "describe") return host.system().describe();
      if (kind === "probe") return probe(item);
      if (kind === "webhook") return deliverWithin(item, webhookEvent(item));
      switch (tool) {
        case "start_session":
        case "startsession":
        case "start":
          return start(item, args);
        case "deliver":
          return deliverWithin(item, args);
        case "status":
          return host.system(runOf(item, args)).status();
        case "stop":
          return host.stop(runOf(item, args));
        default:
          // anything else that carries a payload is treated as an event of the world, as `deliver` would
          if (Object.keys(args).length > 0) return deliverWithin(item, { ...args, type: args.type ?? args.kind ?? tool });
          throw new Error(`unknown_tool: no tool named ${tool || "(none)"}; the operator contract's tools are describe, start_session, deliver, status, stop`);
      }
    },
  };
}
