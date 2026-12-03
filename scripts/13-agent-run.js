// One agent run on testnet, driven by a model.
//   npm run agent:run -- --model claude "Get me a coffee of the day"
//   npm run agent:run -- --model qwen "Book me the latte art workshop"
import fs from "node:fs";
import path from "node:path";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger } from "../agent/ledger-hedera.js";
import { startRun } from "../agent/toolbox.js";
import { runModel, loadPrompt } from "../agent/loop.js";
import { adapterFor } from "../agent/adapters.js";
import { POLICY } from "../agent/policy.js";

const PROMPT = "agent-v1";
const args = process.argv.slice(2);
const mi = args.indexOf("--model");
const modelName = mi >= 0 ? args[mi + 1] : "claude";
const instruction = args.filter((_, i) => i !== mi && i !== mi + 1).join(" ").trim();

const ledger = new HederaLedger();

async function main() {
  if (!instruction) throw new Error('usage: npm run agent:run -- --model claude|qwen "your request"');
  const adapter = adapterFor(modelName);
  const catalog = JSON.parse(fs.readFileSync("agent/catalog.json", "utf8"));
  const tb = await startRun({ ledger, catalog, history: await ledger.history(), policy: POLICY });

  const t0 = Date.now();
  const out = await runModel({ adapter, system: loadPrompt(PROMPT), instruction, toolbox: tb });
  const result = await tb.finish({
    finalText: out.finalText,
    instruction,
    model: adapter.model,
    promptVersion: PROMPT,
    usage: out.usage,
  });

  // The full trace stays on this machine; its sha-256 is on the audit topic.
  fs.mkdirSync("agent/traces", { recursive: true });
  const file = path.join("agent/traces", `${result.runId}.json`);
  fs.writeFileSync(file, JSON.stringify(result.trace, null, 2) + "\n");

  console.log(`\n${adapter.model} · ${result.toolCalls} tool calls · ${Date.now() - t0} ms`);
  for (const a of result.actions) {
    console.log(`  ${a.status.padEnd(18)} ${a.reward_id} x${a.quantity}${a.amount != null ? ` (${a.amount} STAR)` : ""}${a.code ? ` ${a.code}` : ""}`);
    if (a.transfer_tx) console.log(`    ${hashscan.tx(a.transfer_tx)}`);
    if (a.schedule_id) console.log(`    approve: npm run agent:approve -- ${a.schedule_id}`);
  }
  console.log(`\nagent: ${out.finalText}`);
  console.log(`\ntrace: ${file}  sha256 ${result.traceSha256}`);
  console.log(`audit: ${hashscan.topic(ledger.cfg.topicId)}`);
}

try {
  await main();
} catch (err) {
  console.error("❌ Error:", err.message);
  if (err.transactionId) console.error("Transaction ID:", err.transactionId.toString());
  process.exitCode = 1;
} finally {
  ledger.close();
}
