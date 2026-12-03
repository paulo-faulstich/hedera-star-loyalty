// The member's side: changing the delegation and answering an approval request.
// Used by scripts 10 and 12 and by the Member view (server.js). Each action is one transaction
// signed with the member's key, plus one event on the audit topic.
import { AccountAllowanceApproveTransaction, ScheduleSignTransaction } from "@hiero-ledger/sdk";
import { readAllowanceUnits } from "./ledger-hedera.js";
import { POLICY, toUnits } from "./policy.js";

export const DELEGATION_ACTIONS = Object.freeze({ grant: "granted", resume: "granted", pause: "paused", revoke: "revoked" });

export async function setDelegation(ledger, { action, budget, memberKey }) {
  if (!DELEGATION_ACTIONS[action]) throw new Error(`unknown action "${action}". Use grant N, pause, resume N or revoke.`);
  const amount = action === "pause" || action === "revoke" ? 0 : Number(budget ?? POLICY.budget);
  if (!(amount >= 0)) throw new Error("amount must be a number of STAR");

  const { member, agent, tokenId } = ledger.cfg;
  // An HTS allowance is a running total the spender can draw down, not a per-transaction cap.
  // Setting it to 0 is how a fungible-token allowance is paused or revoked.
  const tx = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(tokenId, member, agent, toUnits(amount))
    .freezeWith(ledger.platform)
    .sign(memberKey);
  const resp = await tx.execute(ledger.platform);
  await resp.getReceipt(ledger.platform);
  const txId = resp.transactionId.toString();

  await ledger.audit({
    event: "agent_delegation",
    action: DELEGATION_ACTIONS[action],
    budget: amount,
    limits: { per_request: POLICY.perRequest, daily: POLICY.daily },
    policy_version: POLICY.version,
    tx_id: txId,
  });
  return { action: DELEGATION_ACTIONS[action], budget: amount, txId };
}

// The agent reads its budget from the mirror node, which trails consensus by a few seconds.
// Resolves true once the new allowance is visible there, false after about 30 s.
export async function waitForAllowance(cfg, budget, { tries = 15, everyMs = 2000 } = {}) {
  const target = toUnits(budget);
  for (let i = 0; i < tries; i++) {
    if ((await readAllowanceUnits(cfg)) === target) return true;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return false;
}

// Approval is a signature on the network, not a flag in a database.
export async function signApproval(ledger, { scheduleId, memberKey }) {
  const tx = await new ScheduleSignTransaction().setScheduleId(scheduleId).freezeWith(ledger.platform).sign(memberKey);
  const resp = await tx.execute(ledger.platform);
  let receipt;
  try {
    receipt = await resp.getReceipt(ledger.platform);
  } catch (err) {
    // Signing twice is harmless: the network executes a schedule once.
    if (err.status?.toString() === "SCHEDULE_ALREADY_EXECUTED") return { result: "already_executed", signTx: null, transferTx: null };
    throw err;
  }
  const transferTx = receipt.scheduledTransactionId?.toString() ?? null;
  await ledger.audit({ event: "agent_approval_resolved", schedule_id: scheduleId, result: "signed", transfer_tx: transferTx });
  return { result: "signed", signTx: resp.transactionId.toString(), transferTx };
}

// Declining moves nothing: without the member's signature the schedule never executes and expires.
export async function declineApproval(ledger, { scheduleId }) {
  await ledger.audit({ event: "agent_approval_resolved", schedule_id: scheduleId, result: "declined" });
  return { result: "declined" };
}
