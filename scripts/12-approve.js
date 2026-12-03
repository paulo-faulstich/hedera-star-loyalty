// The member answers an approval request.
//   npm run agent:approve -- 0.0.12345             member signs: the scheduled payment executes
//   npm run agent:approve -- 0.0.12345 --decline   logged as declined; without the signature it never executes
import { ScheduleSignTransaction } from "@hiero-ledger/sdk";
import { loadKey } from "../lib/client.js";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger } from "../agent/ledger-hedera.js";

const [scheduleId, flag] = process.argv.slice(2);
const ledger = new HederaLedger();

async function main() {
  if (!scheduleId) throw new Error("usage: npm run agent:approve -- <schedule_id> [--decline]");

  if (flag === "--decline") {
    await ledger.audit({ event: "agent_approval_resolved", schedule_id: scheduleId, result: "declined" });
    console.log(`✅ ${scheduleId} declined. It cannot execute without the member's signature and will expire.`);
    return;
  }

  // Approval is a signature on the network, not a flag in a database.
  const tx = await new ScheduleSignTransaction()
    .setScheduleId(scheduleId)
    .freezeWith(ledger.platform)
    .sign(loadKey("CUSTOMER_KEY"));
  const resp = await tx.execute(ledger.platform);
  let receipt;
  try {
    receipt = await resp.getReceipt(ledger.platform);
  } catch (err) {
    // Signing twice is harmless: the network executes a schedule once.
    if (err.status?.toString() === "SCHEDULE_ALREADY_EXECUTED") {
      console.log(`✅ ${scheduleId} was already signed and executed. Nothing to do.`);
      return;
    }
    throw err;
  }
  const transferTx = receipt.scheduledTransactionId?.toString() ?? null;

  await ledger.audit({ event: "agent_approval_resolved", schedule_id: scheduleId, result: "signed", transfer_tx: transferTx });
  console.log(`✅ ${scheduleId} signed by the member`);
  console.log(`   sign:     ${hashscan.tx(resp.transactionId.toString())}`);
  if (transferTx) console.log(`   transfer: ${hashscan.tx(transferTx)}`);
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
