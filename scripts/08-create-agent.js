import { PrivateKey, AccountCreateTransaction, Hbar } from "@hiero-ledger/sdk";
import { buildClient } from "../lib/client.js";
import { appendEnv } from "../lib/env.js";
import { hashscan } from "../lib/hashscan.js";

const client = buildClient();

async function main() {
  if (process.env.AGENT_ID) {
    console.log(`Agent already in .env — skipping. AGENT_ID=${process.env.AGENT_ID}`);
    return;
  }

  const key = PrivateKey.generateECDSA();

  // Zero automatic associations and no association with STAR, ever: the network rejects any STAR sent
  // to this account, so the agent can move the member's STAR but can never hold it or pay itself.
  // The 5 HBAR are its own fee budget.
  const resp = await new AccountCreateTransaction()
    .setKey(key.publicKey)
    .setInitialBalance(new Hbar(5))
    .setMaxAutomaticTokenAssociations(0)
    .setAccountMemo("STAR member agent (testnet)")
    .execute(client);
  const receipt = await resp.getReceipt(client);
  const agentId = receipt.accountId.toString();

  appendEnv({ AGENT_ID: agentId, AGENT_KEY: key.toStringRaw() }, "member agent created");
  console.log(`✅ agent    → ${agentId}`);
  console.log(`   ${hashscan.account(agentId)}`);
  console.log("\n📝 AGENT_ID + AGENT_KEY appended to .env");
}

try {
  await main();
} catch (err) {
  console.error("❌ Error:", err.message);
  if (err.transactionId) console.error("Transaction ID:", err.transactionId.toString());
  process.exitCode = 1;
} finally {
  client.close();
}
