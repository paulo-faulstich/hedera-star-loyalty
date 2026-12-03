// The member's side of the delegation. Every change is one transaction signed by the member,
// and one agent_delegation event on the audit topic.
//   npm run agent:delegate -- grant 100     set the budget (allowance) to 100 STAR
//   npm run agent:delegate -- pause         allowance to 0, agent stops
//   npm run agent:delegate -- resume 60     allowance back to 60 STAR
//   npm run agent:delegate -- revoke        allowance to 0, delegation ended
import { AccountAllowanceApproveTransaction } from "@hiero-ledger/sdk";
import { loadKey } from "../lib/client.js";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger, readAllowanceUnits } from "../agent/ledger-hedera.js";
import { POLICY, toUnits } from "../agent/policy.js";

const [action = "grant", amountArg] = process.argv.slice(2);
const ACTIONS = { grant: "granted", resume: "granted", pause: "paused", revoke: "revoked" };
const ledger = new HederaLedger();

async function main() {
  if (!ACTIONS[action]) throw new Error(`unknown action "${action}". Use grant N, pause, resume N or revoke.`);
  const budget = action === "pause" || action === "revoke" ? 0 : Number(amountArg ?? POLICY.budget);
  if (!(budget >= 0)) throw new Error("amount must be a number of STAR");

  const { member, agent, tokenId } = ledger.cfg;
  // An HTS allowance is a running total the spender can draw down, not a per-transaction cap.
  // Setting it to 0 is how a fungible-token allowance is paused or revoked.
  const tx = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(tokenId, member, agent, toUnits(budget))
    .freezeWith(ledger.platform)
    .sign(loadKey("CUSTOMER_KEY"));
  const resp = await tx.execute(ledger.platform);
  await resp.getReceipt(ledger.platform);
  const txId = resp.transactionId.toString();

  await ledger.audit({
    event: "agent_delegation",
    action: ACTIONS[action],
    budget,
    limits: { per_request: POLICY.perRequest, daily: POLICY.daily },
    policy_version: POLICY.version,
    tx_id: txId,
  });

  console.log(`✅ delegation ${ACTIONS[action]}: budget ${budget} STAR for agent ${agent}`);
  console.log(`   ${hashscan.tx(txId)}`);

  // The agent reads its budget from the mirror node, which trails consensus by a few seconds.
  // Wait until the new allowance is visible, so a run started right after this sees it.
  const target = toUnits(budget);
  for (let i = 0; i < 15; i++) {
    if ((await readAllowanceUnits(ledger.cfg)) === target) {
      console.log("   visible on the mirror node");
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log("   ⚠️ not yet visible on the mirror node after 30 s; wait a moment before running the agent");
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
