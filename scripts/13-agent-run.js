// One agent run on testnet, driven by a model.
//   npm run agent:run -- --model claude "Get me a coffee of the day"
//   npm run agent:run -- --model qwen "Book me the latte art workshop"
import path from "node:path";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger } from "../agent/ledger-hedera.js";
import { runAgent } from "../agent/run.js";

const args = process.argv.slice(2);
const mi = args.indexOf("--model");
const modelName = mi >= 0 ? args[mi + 1] : "claude";
const instruction = args.filter((_, i) => mi < 0 || (i !== mi && i !== mi + 1)).join(" ").trim();

const ledger = new HederaLedger();

async function main() {
  if (!instruction) throw new Error('usage: npm run agent:run -- --model claude|qwen "your request"');
  const { model, finalText, ms, result, traceFile } = await runAgent({ ledger, modelName, instruction });

  console.log(`\n${model} · ${result.toolCalls} tool calls · ${ms} ms`);
  for (const a of result.actions) {
    console.log(`  ${a.status.padEnd(18)} ${a.reward_id} x${a.quantity}${a.amount != null ? ` (${a.amount} STAR)` : ""}${a.code ? ` ${a.code}` : ""}`);
    if (a.transfer_tx) console.log(`    ${hashscan.tx(a.transfer_tx)}`);
    if (a.schedule_id) console.log(`    approve: npm run agent:approve -- ${a.schedule_id}`);
  }
  console.log(`\nagent: ${finalText}`);
  console.log(`\ntrace: ${path.relative(process.cwd(), traceFile)}  sha256 ${result.traceSha256}`);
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
