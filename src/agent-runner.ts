import fs from "node:fs";
import path from "node:path";
import { query, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { debug, problem } from "./debug-log.js";
import type { ToolDef } from "./market-tools.js";

/**
 * One agent at work: a role, what it is told, and the tools it may use. The
 * Claude Agent SDK runs the loop — asks the model, runs the tools it calls,
 * hands it their answers — and every tool call comes back to `call`, where our
 * own rules stand (market-gate.ts).
 */
export interface AgentJob {
  role: string;
  system: string;
  prompt: string;
  tools: ToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  maxTurns: number;
  signal?: AbortSignal;
  /** how long the model may think before it acts; left out, as long as it likes */
  thinking?: "little" | "none";
  timeoutMs?: number;
}

export interface AgentDone {
  text: string;
  turns: number;
  costUsd: number;
  /** set when the model could not be reached or the run was cut short */
  error?: string;
}

export interface AgentRunner {
  run(job: AgentJob): Promise<AgentDone>;
}

/** deepseek-flash per million tokens. What it read from its cache costs less; it is counted in full, so the budget errs on the safe side. */
const PRICE = { input: 0.15, output: 0.6 };

export interface SdkOptions {
  apiKey: string;
  /** where the SDK may keep its own files; nothing of the user's settings is read */
  homeDir: string;
  model?: string;
  baseUrl?: string;
  /** sent along with every request */
  extraBody?: Record<string, unknown>;
  timeoutMs?: number;
}

export const TOO_LONG = "the agent took too long";

export class SdkRunner implements AgentRunner {
  constructor(private readonly o: SdkOptions) {}

  async run(job: AgentJob): Promise<AgentDone> {
    const model = this.o.model ?? "deepseek-flash";
    fs.mkdirSync(this.o.homeDir, { recursive: true });
    const abort = new AbortController();
    const stop = (): void => abort.abort();
    job.signal?.addEventListener("abort", stop, { once: true });
    if (job.signal?.aborted) stop();
    const timer = setTimeout(stop, job.timeoutMs ?? this.o.timeoutMs ?? 100_000);
    const done: AgentDone = { text: "", turns: 0, costUsd: 0 };
    const spent = new Map<string, number>(); // by the model's answer: an agent that is cut short has cost all the same
    const cost = (u: { input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; output_tokens?: number | null }): number =>
      (((u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)) * PRICE.input + (u.output_tokens ?? 0) * PRICE.output) / 1_000_000;
    try {
      const run = query({
        prompt: job.prompt,
        options: {
          model,
          systemPrompt: job.system,
          mcpServers: { market: this.serve(job) },
          allowedTools: ["mcp__market__*"],
          tools: [], // none of the SDK's own: no files, no shell, no web
          settingSources: [],
          persistSession: false,
          maxTurns: job.maxTurns,
          abortController: abort,
          ...(job.thinking === "little" ? { effort: "low" as const } : job.thinking === "none" ? { thinking: { type: "disabled" as const } } : {}),
          env: {
            PATH: process.env.PATH,
            HOME: this.o.homeDir,
            CLAUDE_CONFIG_DIR: path.join(this.o.homeDir, ".claude"),
            ANTHROPIC_BASE_URL: this.o.baseUrl ?? "https://api.deepseek.com/anthropic",
            ANTHROPIC_AUTH_TOKEN: this.o.apiKey,
            ANTHROPIC_MODEL: model,
            ANTHROPIC_SMALL_FAST_MODEL: model,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            // a model that thinks unless told otherwise is told so in the request itself
            ...(this.o.extraBody || job.thinking === "none" ? { CLAUDE_CODE_EXTRA_BODY: JSON.stringify({ ...this.o.extraBody, ...(job.thinking === "none" ? { thinking: { type: "disabled" } } : {}) }) } : {}),
          },
        },
      });
      for await (const m of run) {
        if (m.type === "assistant") spent.set(m.message.id, cost(m.message.usage));
        if (m.type === "assistant") for (const part of m.message.content) if (part.type === "text" && part.text.trim()) debug("agent_says", { text: part.text });
        if (m.type !== "result") continue;
        done.turns = m.num_turns;
        done.costUsd = cost(m.usage);
        if (m.subtype === "success" && !m.is_error) done.text = m.result;
        else done.error = m.subtype === "success" ? m.result : `${m.subtype}: ${m.errors.join("; ")}`;
      }
    } catch (error) {
      problem("agent_failed", error, { role: job.role });
      done.error = abort.signal.aborted ? (job.signal?.aborted ? "stopped" : TOO_LONG) : error instanceof Error ? error.message : String(error);
    } finally {
      done.costUsd ||= [...spent.values()].reduce((a, b) => a + b, 0);
      clearTimeout(timer);
      job.signal?.removeEventListener("abort", stop);
    }
    return done;
  }

  /** The market's tools under their own names and schemas, answered in this process: the door token never leaves it. */
  private serve(job: AgentJob): McpSdkServerConfigWithInstance {
    const server = new Server({ name: "market", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: job.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: "object" } })) }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      const { text, isError } = await job.call(r.params.name, r.params.arguments ?? {});
      return { content: [{ type: "text" as const, text }], isError };
    });
    return { type: "sdk", name: "market", instance: server as unknown as McpSdkServerConfigWithInstance["instance"] };
  }
}
