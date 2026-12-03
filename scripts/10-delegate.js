// The member's side of the delegation. Every change is one transaction signed by the member,
// and one agent_delegation event on the audit topic.
//   npm run agent:delegate -- grant 100     set the budget (allowance) to 100 STAR
//   npm run agent:delegate -- pause         allowance to 0, agent stops
//   npm run agent:delegate -- resume 60     allowance back to 60 STAR
//   npm run agent:delegate -- revoke        allowance to 0, delegation ended
import { loadKey } from "../lib/client.js";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger } from "../agent/ledger-hedera.js";
import { setDelegation, waitForAllowance } from "../agent/member.js";

const [action = "grant", amountArg] = process.argv.slice(2);
const ledger = new HederaLedger();

async function main() {
  const d = await setDelegation(ledger, { action, budget: amountArg, memberKey: loadKey("CUSTOMER_KEY") });
  console.log(`✅ delegation ${d.action}: budget ${d.budget} STAR for agent ${ledger.cfg.agent}`);
  console.log(`   ${hashscan.tx(d.txId)}`);

  // Wait until the new allowance is visible on the mirror node, so a run started right after this sees it.
  if (await waitForAllowance(ledger.cfg, d.budget)) console.log("   visible on the mirror node");
  else console.log("   ⚠️ not yet visible on the mirror node after 30 s; wait a moment before running the agent");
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
