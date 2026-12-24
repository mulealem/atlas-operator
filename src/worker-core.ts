import { asRecord, extractArgs, extractTool, type RelayItem } from "./relay.js";
import type { OperatorSystem } from "./system.js";

/**
 * What the worker does with one item of the relay's inbox — the operator
 * contract: describe, start_session, deliver, status, stop. Kept apart from
 * the process wiring (worker.ts) so a test can drive it against a fake relay
 * and fake doors.
 */

export interface OperatorHandler {
  handle(item: RelayItem, kind: string): Promise<Record<string, unknown>>;
}

export interface HandlerOptions {
  /** how long a `deliver` reply waits for the handling before it reports the claim */
  deliverWaitMs?: number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export function createOperatorHandler(sys: OperatorSystem, opts: HandlerOptions = {}): OperatorHandler {
  const deliverWaitMs = opts.deliverWaitMs ?? 20_000;
  const log = opts.log ?? (() => undefined);

  /** The first answer to an event id: a repeated delivery answers with the same object, as the contract's idempotence rule reads it. */
  const firstAnswers = new Map<string, Record<string, unknown>>();
  /** An event: claimed at once and handled in order; the reply waits a bounded time, then reports the claim. */
  async function deliverWithin(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const firstEventId = String(raw.event_id ?? raw.eventId ?? raw.id ?? "");
    if (firstEventId && firstAnswers.has(firstEventId)) return firstAnswers.get(firstEventId)!;
    const handling = sys.deliver(raw).catch((error: unknown) => ({ ok: false, accepted: false, status: "failed", error: (error instanceof Error ? error.message : String(error)).slice(0, 400) }));
    const eventId = firstEventId;
    const claimed = new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ ok: true, accepted: true, status: "deferred", event_id: eventId, duplicate: false, queued: true, note: "claimed and durable; it is handled in arrival order" }), deliverWaitMs));
    const first = await Promise.race([handling, claimed]);
    if ("queued" in first) {
      // the event is claimed and durable; the answer it has now is the answer a repeat gets, and the handling continues
      if (eventId) firstAnswers.set(eventId, first);
      void handling.then((r: Record<string, unknown>) => {
        if (eventId && firstAnswers.get(eventId) === first) firstAnswers.set(eventId, r);
        log("event_handled_late", { result: r });
      });
    } else if (eventId) firstAnswers.set(eventId, first);
    return first;
  }

  /** A webhook item is an event like any other, once its body is unwrapped. */
  function webhookEvent(item: RelayItem): Record<string, unknown> {
    const body = asRecord(item.body ?? item.data ?? item.payload) ?? {};
    const inner = asRecord(body.data) ?? {};
    return { event_id: String(item.id ?? item.message_id ?? body.id ?? ""), type: String(item.type ?? item.event_type ?? body.type ?? "webhook"), ...body, ...inner };
  }

  async function probe(item: RelayItem): Promise<Record<string, unknown>> {
    const request = typeof item.request === "object" && item.request ? (item.request as Record<string, unknown>) : {};
    const target = [item.url, item.endpoint_url, request.url].find((v): v is string => typeof v === "string" && /^https?:\/\//.test(v));
    if (!target) return { ok: true, ...sys.describe() };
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
      if (kind === "health" || tool === "describe") return sys.describe();
      if (kind === "probe") return probe(item);
      if (kind === "webhook") return deliverWithin(webhookEvent(item));
      switch (tool) {
        case "start_session":
        case "startsession":
        case "start":
          return sys.startSession(args);
        case "deliver":
          return deliverWithin(args);
        case "status":
          return sys.status();
        case "stop":
          return sys.stop();
        default:
          // anything else that carries a payload is treated as an event of the world, as `deliver` would
          if (Object.keys(args).length > 0) return deliverWithin({ ...args, type: args.type ?? args.kind ?? tool });
          throw new Error(`unknown_tool: no tool named ${tool || "(none)"}; the operator contract's tools are describe, start_session, deliver, status, stop`);
      }
    },
  };
}
