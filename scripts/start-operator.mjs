// Boots the operator contract endpoint locally.
//   node scripts/start-operator.mjs [--port 4321]
// With DEEPSEEK_API_KEY in the environment (or /root/.config/trp/secrets.env)
// it uses the real model through the Week 2-style gateway; without a key it
// runs on a scripted model client so the endpoint can be exercised offline.
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { OperatorSystem } from "../dist/src/system.js";
import { Gateway, GatewayClient, ScriptedClient } from "../dist/src/gateway.js";
import { startOperatorHttp } from "../dist/src/operator.js";
import { hideSecret, openDebugLog, withModelLog } from "../dist/src/debug-log.js";

const repo = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const port = Number(process.argv[process.argv.indexOf("--port") + 1] ?? 4321);
const home = path.join(repo, "run", `operator-${new Date().toISOString().replace(/[:.]/g, "-")}`);
fs.mkdirSync(home, { recursive: true });

let key = process.env.DEEPSEEK_API_KEY;
if (!key) {
  const secrets = "/root/.config/trp/secrets.env";
  if (fs.existsSync(secrets)) {
    const match = /^DEEPSEEK_API_KEY=(.*)$/m.exec(fs.readFileSync(secrets, "utf8"));
    if (match) key = match[1].trim();
  }
}

hideSecret(key);
openDebugLog(path.join(home, "debug.log")); // npm run log
const model = key
  ? new GatewayClient(new Gateway({ apiKey: key, ledgerDir: path.join(home, "ledger"), budgetUsd: Number(process.env.BUDGET_USD ?? 5), spendPerDayUsd: 5, killFile: path.join(home, "KILL") }))
  : new ScriptedClient(() => '{"action":null,"say":"(scripted dry run: no model key configured)"}');
if (!key) console.error("no DEEPSEEK_API_KEY found — running the scripted dry-run model");

const sys = new OperatorSystem({ homeDir: home, repoDir: repo, tracesDir: path.join(home, "traces"), model: withModelLog(model) });
const endpoint = await startOperatorHttp(sys.deps(), { port });
console.log(`atlas operator endpoint: ${endpoint.url}`);
console.log(`state home: ${home}`);
console.log("tools: describe, start_session, deliver, status, stop");
