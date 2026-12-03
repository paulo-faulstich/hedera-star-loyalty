// One redeem request through the gate on testnet, with no model. Exercises the same path the agent
// uses, so the network side can be checked before any model is involved.
//   npm run agent:redeem -- coffee 1        within limits: redeemed
//   npm run agent:redeem -- workshop 1      above the per-request limit: approval requested
import fs from "node:fs";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger } from "../agent/ledger-hedera.js";
import { startRun } from "../agent/toolbox.js";
import { POLICY } from "../agent/policy.js";

const [rewardId, qtyArg = "1"] = process.argv.slice(2);
const ledger = new HederaLedger();

async function main() {
  if (!rewardId) throw new Error("usage: npm run agent:redeem -- <reward_id> [quantity]");
  const catalog = JSON.parse(fs.readFileSync("agent/catalog.json", "utf8"));
  const tb = await startRun({ ledger, catalog, history: await ledger.history(), policy: POLICY });
  console.log("wallet at start:", tb.start);

  const r = await tb.call("redeem", { reward_id: rewardId, quantity: Number(qtyArg) });
  const result = await tb.finish({ instruction: `manual: ${rewardId} x${qtyArg}`, model: "none (manual)" });

  console.log("\nresult:", r);
  const a = result.actions[0];
  if (a?.transfer_tx) console.log(`transfer: ${hashscan.tx(a.transfer_tx)}`);
  if (a?.schedule_id) {
    console.log(`schedule: https://hashscan.io/testnet/schedule/${a.schedule_id}`);
    console.log(`approve:  npm run agent:approve -- ${a.schedule_id}`);
  }
  console.log(`audit:    ${hashscan.topic(ledger.cfg.topicId)}`);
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
