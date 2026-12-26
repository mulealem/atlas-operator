import fs from "node:fs";
import path from "node:path";
import { debug } from "./debug-log.js";

/**
 * The one-model LLM gateway (adapted from the Week 2 harness's gateway).
 * Speaks the Anthropic Messages API and forwards to one Anthropic-compatible
 * endpoint with one model: deepseek-flash, at DeepSeek or through OpenRouter
 * (model-service.ts). The key lives here and nowhere else; budget and kill file are checked here; every call is
 * logged with its cost (rule R12's source of truth for cost per agent/day).
 */

export interface GatewayCall {
  at: string;
  agent: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  /** who served the model, when a broker chose */
  host?: string;
  error?: string;
}

export interface ChatResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

const PRICES = { input: 0.15, output: 0.6 }; // deepseek-flash per million tokens

export interface GatewayOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  /** sent along with every request */
  extraBody?: Record<string, unknown>;
  ledgerDir: string;
  budgetUsd?: number;
  killFile?: string;
  /** real time between the tries of a call the model's service could not take (ms); empty for none */
  retryMs?: number[];
  spendPerDayUsd?: number;
  /** let the model think before it answers; off by default — thinking tokens ate the whole reply budget and the JSON never came */
  thinking?: boolean;
}

export class Gateway {
  readonly model: string;
  private readonly opts: Required<Pick<GatewayOptions, "apiKey" | "baseUrl" | "ledgerDir" | "model">> & GatewayOptions;
  private spendTotal = 0;
  private spendToday = 0;
  private spendDay = "";
  private readonly callsFile: string;

  constructor(opts: GatewayOptions) {
    this.opts = {
      baseUrl: "https://api.deepseek.com/anthropic",
      model: "deepseek-flash",
      ...opts,
    };
    this.model = this.opts.model;
    this.callsFile = path.join(this.opts.ledgerDir, "llm_calls.jsonl");
    fs.mkdirSync(this.opts.ledgerDir, { recursive: true });
  }

  killEngaged(): boolean {
    return !!this.opts.killFile && fs.existsSync(this.opts.killFile);
  }

  private chargeCheck(): void {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.spendDay) {
      this.spendDay = day;
      this.spendToday = 0;
    }
    if (this.killEngaged()) throw new Error("gateway: kill file present — refusing every model call");
    if (this.opts.budgetUsd !== undefined && this.spendTotal >= this.opts.budgetUsd) {
      throw new Error(`gateway: run budget ${this.opts.budgetUsd} USD spent`);
    }
    if (this.opts.spendPerDayUsd !== undefined && this.spendToday >= this.opts.spendPerDayUsd) {
      throw new Error(`gateway: daily cap ${this.opts.spendPerDayUsd} USD spent (rule R12)`);
    }
  }

  /** One call, asked again when the service was busy, slow or unreachable. A refusal of the request itself is final. */
  async chat(agent: string, system: string, user: string, maxTokens = 700): Promise<ChatResult> {
    const waits = this.opts.retryMs ?? [500, 1_500, 4_000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.chatOnce(agent, system, user, maxTokens);
      } catch (error) {
        const message = error instanceof Error ? `${error.name} ${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
        if (attempt >= waits.length || !/upstream (408|409|425|429|5\d\d)|fetch failed|timeout|aborted|econn|socket|network/i.test(message)) throw error;
        debug("model_retry", { asked_as: agent, attempt: attempt + 1, error: message });
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]! * (0.75 + Math.random() / 2)));
      }
    }
  }

  private async chatOnce(agent: string, system: string, user: string, maxTokens: number): Promise<ChatResult> {
    this.chargeCheck();
    const started = Date.now();
    const body = JSON.stringify({ model: this.opts.model, max_tokens: maxTokens, thinking: { type: this.opts.thinking ? "enabled" : "disabled" }, system, messages: [{ role: "user", content: user }], ...this.opts.extraBody });
    try {
      const response = await fetch(`${this.opts.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": this.opts.apiKey, authorization: `Bearer ${this.opts.apiKey}`, "anthropic-version": "2023-06-01" },
        body,
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) throw new Error(`gateway: upstream ${response.status}: ${(await response.text()).slice(0, 200)}`);
      const data = (await response.json()) as {
        content?: { type: string; text?: string }[];
        usage?: { input_tokens?: number; output_tokens?: number };
        provider?: string;
      };
      const text = (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
      const inputTokens = data.usage?.input_tokens ?? 0;
      const outputTokens = data.usage?.output_tokens ?? 0;
      const costUsd = (inputTokens * PRICES.input + outputTokens * PRICES.output) / 1_000_000;
      this.spendTotal += costUsd;
      this.spendToday += costUsd;
      this.log({ at: new Date().toISOString(), agent, model: this.opts.model, inputTokens, outputTokens, costUsd, latencyMs: Date.now() - started, ...(data.provider ? { host: data.provider } : {}) });
      return { text, inputTokens, outputTokens, costUsd };
    } catch (err) {
      this.log({ at: new Date().toISOString(), agent, model: this.opts.model, inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  private log(call: GatewayCall): void {
    fs.appendFileSync(this.callsFile, JSON.stringify(call) + "\n");
  }

  spend(): { total: number; today: number } {
    return { total: this.spendTotal, today: this.spendToday };
  }
}

export interface ModelClient {
  complete(agent: string, system: string, user: string, maxTokens?: number): Promise<ChatResult>;
}

export class GatewayClient implements ModelClient {
  constructor(private readonly gateway: Gateway) {}
  complete(agent: string, system: string, user: string, maxTokens?: number): Promise<ChatResult> {
    return this.gateway.chat(agent, system, user, maxTokens);
  }
}

/**
 * A deterministic client for tests and dry runs: returns scripted answers.
 * It never touches the network and records its calls through the same shape.
 */
export class ScriptedClient implements ModelClient {
  readonly calls: { agent: string; system: string; user: string }[] = [];
  constructor(private readonly script: (agent: string, system: string, user: string) => string) {}
  async complete(agent: string, system: string, user: string): Promise<ChatResult> {
    this.calls.push({ agent, system, user });
    return { text: this.script(agent, system, user), inputTokens: 100, outputTokens: 50, costUsd: 0.00005 };
  }
}
