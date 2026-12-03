// The member answers an approval request.
//   npm run agent:approve -- 0.0.12345             member signs: the scheduled payment executes
//   npm run agent:approve -- 0.0.12345 --decline   logged as declined; without the signature it never executes
import { loadKey } from "../lib/client.js";
import { hashscan } from "../lib/hashscan.js";
import { HederaLedger } from "../agent/ledger-hedera.js";
import { signApproval, declineApproval } from "../agent/member.js";

const [scheduleId, flag] = process.argv.slice(2);
const ledger = new HederaLedger();

async function main() {
  if (!scheduleId) throw new Error("usage: npm run agent:approve -- <schedule_id> [--decline]");

  if (flag === "--decline") {
    await declineApproval(ledger, { scheduleId });
    console.log(`✅ ${scheduleId} declined. It cannot execute without the member's signature and will expire.`);
    return;
  }

  const r = await signApproval(ledger, { scheduleId, memberKey: loadKey("CUSTOMER_KEY") });
  if (r.result === "already_executed") {
    console.log(`✅ ${scheduleId} was already signed and executed. Nothing to do.`);
    return;
  }
  console.log(`✅ ${scheduleId} signed by the member`);
  console.log(`   sign:     ${hashscan.tx(r.signTx)}`);
  if (r.transferTx) console.log(`   transfer: ${hashscan.tx(r.transferTx)}`);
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
