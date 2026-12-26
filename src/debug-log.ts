import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { ModelClient } from "./gateway.js";

/**
 * The debug log: one file (`<home>/debug.log`) that tells what happened, in
 * order, and why something went wrong. One JSON line per happening. Every line
 * written while an event is worked on carries that event's id, and the turn,
 * agent and company where there are any, so one event can be followed from its
 * arrival to its answer although six turns may run at once. `npm run log` reads it.
 *
 * It is for a person who is looking for a fault; nothing in the system reads it
 * back. It never stops the work: a line that cannot be written is dropped. Keys
 * and door tokens are taken out before a line is written (see `hideSecret`).
 */
export type Fields = Record<string, unknown>;

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const OLD_FILES = 3; // debug.1.log is the newest of the old ones
const MAX_TEXT = 4_000;
const MAX_PROMPT = 24_000;
const HIDDEN = "<hidden>";
const SECRET_NAME = /token|secret|password|passwd|authorization|bearer|credential|(api|relay|access|private|model)[_-]?key/i;
/** What a start_session may call a token; wider, since a value under one of these is hidden wherever it turns up. */
const MAY_HOLD_SECRET = /token|secret|key|auth|bearer|access|password|credential/i;

let file: string | undefined;
let bytes = 0;
let maxBytes = MAX_FILE_BYTES;
const secrets = new Set<string>();
const about = new AsyncLocalStorage<Fields>();

/** From here on the process writes to this file. Without it every call below does nothing. */
export function openDebugLog(to: string | undefined, opts: { maxBytes?: number } = {}): void {
  file = to;
  maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  bytes = 0;
  if (!to) return;
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    bytes = fs.existsSync(to) ? fs.statSync(to).size : 0;
  } catch {
    // no log is better than no worker
  }
}

/** A value that must never be written, whatever text it turns up in (an error message with an address in it, say). */
export function hideSecret(value: string | undefined): void {
  if (!value || value.length < 8) return;
  secrets.add(value);
  secrets.add(encodeURIComponent(value));
}

/** The same for every token or key inside a record, such as the arguments of start_session. */
export function hideSecretsIn(value: unknown, named = false): void {
  if (typeof value === "string") {
    for (const m of value.matchAll(/[?&][\w-]*(?:token|key|secret|auth)[\w-]*=([^&#\s]+)/gi)) hideSecret(m[1]);
    if (named && value.length >= 12 && !/\s|^https?:/.test(value)) hideSecret(value);
    if (named && /^bearer\s+\S+$/i.test(value)) hideSecret(value.split(/\s+/)[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) hideSecretsIn(v, named);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) hideSecretsIn(v, named || MAY_HOLD_SECRET.test(k));
  }
}

/** Everything logged inside `work` carries these fields as well, across every await. */
export function within<T>(fields: Fields, work: () => T): T {
  return about.run({ ...about.getStore(), ...fields }, work);
}

/** The same for work of its own: what it was started from is left behind. */
export function afresh<T>(fields: Fields, work: () => T): T {
  return about.run(fields, work);
}

/** Something happened. */
export function debug(event: string, fields: Fields = {}): void {
  write("info", event, fields);
}

/** Something went wrong: the message, what caused it, and where in the code. */
export function problem(event: string, error: unknown, fields: Fields = {}): void {
  write("error", event, { ...fields, ...describeError(error) });
}

/** What an error was caused by, all the way down; undefined when it does not say. */
export function causeOf(error: unknown): string | undefined {
  const told: string[] = [];
  for (let e = error instanceof Error ? (error as { cause?: unknown }).cause : undefined; e !== undefined && told.length < 4; e = e instanceof Error ? (e as { cause?: unknown }).cause : undefined) {
    // one that gathers several (each address of a name that was tried) says nothing itself
    const inner = e instanceof AggregateError && !e.message ? e.errors[0] : e;
    told.push(inner instanceof Error ? `${inner.name}: ${inner.message}` : String(inner));
  }
  return told.length > 0 ? told.join(" ← ") : undefined;
}

function describeError(error: unknown): Fields {
  if (!(error instanceof Error)) return { error: String(error) };
  const { code } = error as { code?: unknown };
  const cause = causeOf(error);
  return {
    error: error.message,
    ...(code !== undefined ? { code } : {}),
    ...(cause !== undefined ? { cause } : {}),
    stack: error.stack,
  };
}

function write(level: "info" | "error", event: string, fields: Fields): void {
  if (!file) return;
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), level, event, ...(clean({ ...about.getStore(), ...fields }) as Fields) }) + "\n";
    const size = Buffer.byteLength(line);
    if (bytes > 0 && bytes + size > maxBytes) rotate(file);
    fs.appendFileSync(file, line, { mode: 0o600 }); // it holds what customers wrote: for its owner only
    bytes += size;
  } catch {
    // the log is for the record; it never stops the work
  }
}

function rotate(from: string): void {
  const old = (n: number): string => from.replace(/(\.log)?$/, `.${n}.log`);
  for (let n = OLD_FILES - 1; n >= 1; n--) if (fs.existsSync(old(n))) fs.renameSync(old(n), old(n + 1));
  fs.renameSync(from, old(1));
  bytes = 0;
}

function clean(value: unknown, name = "", depth = 0): unknown {
  if (typeof value === "string") {
    if (SECRET_NAME.test(name) && value !== "") return HIDDEN;
    return cut(withoutSecrets(value), /^(prompt|system|answer)$/.test(name) ? MAX_PROMPT : MAX_TEXT);
  }
  if (typeof value === "bigint") return String(value);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  if (depth > 8) return "…";
  if (Array.isArray(value)) return [...value.slice(0, 60).map((v) => clean(v, name, depth + 1)), ...(value.length > 60 ? [`… ${value.length - 60} more`] : [])];
  // under a name like "tokens" every value is one, whatever it is called itself
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutSecrets(k), clean(v, SECRET_NAME.test(name) ? name : k, depth + 1)]));
}

function withoutSecrets(text: string): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join(HIDDEN);
  return out.replace(/([?&][\w-]*(?:token|key|secret)[\w-]*=)[^&#\s"']+/gi, `$1${HIDDEN}`).replace(/\b(Bearer\s+)[\w.~+/=-]{8,}/g, `$1${HIDDEN}`);
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}… (${text.length - max} characters more)` : text);

/** The model with every question and answer on record: what an agent was shown is where most faults start. */
export function withModelLog(model: ModelClient): ModelClient {
  return {
    async complete(agent, system, user, maxTokens) {
      const started = Date.now();
      const asked = { asked_as: agent, system, prompt: user };
      try {
        const r = await model.complete(agent, system, user, maxTokens);
        debug("model_call", { ...asked, answer: r.text, input_size: r.inputTokens, output_size: r.outputTokens, cost_usd: r.costUsd, ms: Date.now() - started });
        return r;
      } catch (error) {
        problem("model_call_failed", error, { ...asked, ms: Date.now() - started });
        throw error;
      }
    },
  };
}
