import fs from "node:fs";

/**
 * Where the model is reached. It is the same model either way: DeepSeek's
 * `deepseek-flash` is DeepSeek-V4.1-Flash-1214 (its price page, 25 December
 * 2026), and OpenRouter offers that version by its own name, from many hosts.
 * Some run it compressed to 4 bits, and the cheapest is taken unless we say
 * otherwise, so only hosts that state 8 bits or more are allowed, a few of them
 * first. DeepSeek itself may train on what it is sent; the owner's OpenRouter
 * account shuts such hosts out, and that is left as it is.
 */
export interface ModelService {
  name: "openrouter" | "deepseek";
  apiKey: string;
  /** an endpoint that speaks the Anthropic Messages API, without /v1/messages */
  baseUrl: string;
  model: string;
  /** sent along with every request */
  extraBody?: Record<string, unknown>;
}

const SERVICES = {
  openrouter: { key: "ATLAS_OPENROUTER_API_KEY", baseUrl: "https://openrouter.ai/api", model: "deepseek/deepseek-v4.1-flash-1214", extraBody: { provider: { order: ["deepinfra", "siliconflow", "parasail"], quantizations: ["fp8", "fp16", "bf16", "fp32"], allow_fallbacks: true } } },
  deepseek: { key: "DEEPSEEK_API_KEY", baseUrl: "https://api.deepseek.com/anthropic", model: "deepseek-flash", extraBody: undefined },
} as const;

export const SECRETS_FILE = "/root/.config/trp/secrets.env";

/** A secret from the environment, else from a root-only file. Never logged. */
export function secret(names: string[], file: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const n of names) if (env[n]) return env[n];
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, "utf8");
  for (const n of names) {
    const found = new RegExp(`^${n}=(.*)$`, "m").exec(text)?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (found) return found;
  }
  return undefined;
}

/** OpenRouter when there is a key for it, else DeepSeek; ATLAS_MODEL_SERVICE names one of them. One key is never used in place of the other. */
export function modelService(env: NodeJS.ProcessEnv = process.env, file = SECRETS_FILE): ModelService {
  const asked = env.ATLAS_MODEL_SERVICE;
  if (asked && !(asked in SERVICES)) throw new Error(`ATLAS_MODEL_SERVICE is "${asked}"; it can be ${Object.keys(SERVICES).join(" or ")}`);
  for (const name of asked ? [asked as ModelService["name"]] : (["openrouter", "deepseek"] as const)) {
    const { key, ...service } = SERVICES[name];
    const apiKey = secret([key], file, env);
    if (apiKey) return { name, apiKey, ...service };
  }
  throw new Error(`no ${asked ? SERVICES[asked as ModelService["name"]].key : "ATLAS_OPENROUTER_API_KEY or DEEPSEEK_API_KEY"} in the environment or ${file}`);
}
