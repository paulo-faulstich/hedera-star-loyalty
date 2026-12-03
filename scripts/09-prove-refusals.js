// Proves on testnet the three things the agent design takes for granted, so the simulated ledger
// used by the evals is not assuming anything the network does not actually do:
//   1. The agent cannot move more than the allowance.        -> AMOUNT_EXCEEDS_ALLOWANCE
//   2. The agent cannot receive STAR.                         -> TOKEN_NOT_ASSOCIATED_TO_ACCOUNT
//   3. The agent cannot write to the audit topic.             -> INVALID_SIGNATURE
// Run it before granting the delegation: it sets the allowance to 1 STAR and back to 0.
import {
  AccountAllowanceApproveTransaction,
  TransferTransaction,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import { buildClient, loadKey } from "../lib/client.js";
import { hashscan } from "../lib/hashscan.js";
import { agentConfig, buildAgentClient } from "../agent/ledger-hedera.js";
import { toUnits } from "../agent/policy.js";

const platform = buildClient();
const agentClient = buildAgentClient();
const cfg = agentConfig();
const memberKey = loadKey("CUSTOMER_KEY");

async function setAllowance(star) {
  const tx = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(cfg.tokenId, cfg.member, cfg.agent, toUnits(star))
    .freezeWith(platform)
    .sign(memberKey);
  await (await tx.execute(platform)).getReceipt(platform);
}

async function expectRefusal(label, expected, fn) {
  let resp;
  try {
    resp = await fn();
    await resp.getReceipt(resp.client ?? platform);
    console.log(`❌ ${label}: the network accepted it (expected ${expected.join(" or ")})`);
    process.exitCode = 1;
  } catch (err) {
    const status = err.status ? err.status.toString() : err.message;
    const txId = (err.transactionId ?? resp?.transactionId)?.toString();
    const ok = expected.includes(status);
    console.log(`${ok ? "✅" : "❌"} ${label}: ${status}`);
    if (txId) console.log(`   ${hashscan.tx(txId)}`);
    if (!ok) process.exitCode = 1;
  }
}

async function main() {
  console.log(`agent ${cfg.agent} · member ${cfg.member} · token ${cfg.tokenId}\n`);
  await setAllowance(1);
  console.log("allowance member → agent set to 1 STAR (temporary)\n");

  await expectRefusal("agent moves 2 STAR on a 1 STAR allowance", ["AMOUNT_EXCEEDS_ALLOWANCE"], async () => {
    const r = await new TransferTransaction()
      .addApprovedTokenTransfer(cfg.tokenId, cfg.member, -toUnits(2))
      .addTokenTransfer(cfg.tokenId, cfg.brand, toUnits(2))
      .execute(agentClient);
    r.client = agentClient;
    return r;
  });

  await expectRefusal("platform sends 1 STAR to the agent", ["TOKEN_NOT_ASSOCIATED_TO_ACCOUNT"], async () => {
    return new TransferTransaction()
      .addTokenTransfer(cfg.tokenId, process.env.OPERATOR_ID, -toUnits(1))
      .addTokenTransfer(cfg.tokenId, cfg.agent, toUnits(1))
      .execute(platform);
  });

  await expectRefusal("agent writes to the audit topic", ["INVALID_SIGNATURE"], async () => {
    const r = await new TopicMessageSubmitTransaction()
      .setTopicId(cfg.topicId)
      .setMessage(JSON.stringify({ event: "agent_forged", note: "should never land" }))
      .execute(agentClient);
    r.client = agentClient;
    return r;
  });

  await setAllowance(0);
  console.log("\nallowance member → agent set back to 0. Grant the real budget with: npm run agent:delegate -- grant 100");
}

try {
  await main();
} catch (err) {
  console.error("❌ Error:", err.message);
  if (err.transactionId) console.error("Transaction ID:", err.transactionId.toString());
  process.exitCode = 1;
} finally {
  platform.close();
  agentClient.close();
}
