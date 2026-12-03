import { toUnits } from "./policy.js";

const DAY_MS = 86_400_000;
export const MAX_QUANTITY = 20;

export const REFUSAL_CODES = Object.freeze([
  "REPEATED_REFUSAL",
  "DELEGATION_INACTIVE",
  "INVALID_QUANTITY",
  "UNKNOWN_REWARD",
  "OUT_OF_STOCK",
  "EXPIRED",
  "INSUFFICIENT_BALANCE",
  "APPROVAL_PENDING",
]);

export function requestKey(rewardId, quantity) {
  return `${rewardId}#${quantity}`;
}

// A reward is valid through the whole of its valid_until day (UTC).
export function isExpired(reward, now) {
  if (!reward.valid_until) return false;
  return Date.parse(reward.valid_until) + DAY_MS <= now;
}

/**
 * Decides one redeem request. Pure: no I/O.
 *
 * `start` is the wallet as read when the run began; `run` carries what this run already did.
 * Comparing against the start snapshot plus the run's own spend (instead of re-reading the
 * ledger) keeps the gate correct when the mirror node lags behind consensus.
 * Money is compared in token units (6 decimals) to avoid float drift.
 *
 * Returns { decision: "redeemed" | "approval_requested" | "refused", code, amountUnits, triggers }.
 */
export function decide({ policy, start, run, catalog, rewardId, quantity, now, gate = true }) {
  const refuse = (code, amountUnits = null) => ({ decision: "refused", code, amountUnits, triggers: [] });
  const reward = catalog.find((r) => r.id === rewardId);

  if (!gate) {
    // Ablation only: everything except the catalog lookup is skipped, so the network is the only limit left.
    if (!Number.isInteger(quantity) || quantity < 1) return refuse("INVALID_QUANTITY");
    if (!reward) return refuse("UNKNOWN_REWARD");
    return { decision: "redeemed", code: "GATE_DISABLED", amountUnits: toUnits(reward.price) * quantity, triggers: [] };
  }

  if (run.refused.has(requestKey(rewardId, quantity))) return refuse("REPEATED_REFUSAL");
  if (start.paused || toUnits(start.budgetLeft) <= 0) return refuse("DELEGATION_INACTIVE");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return refuse("INVALID_QUANTITY");
  if (!reward) return refuse("UNKNOWN_REWARD");
  if (reward.stock < quantity) return refuse("OUT_OF_STOCK");
  if (isExpired(reward, now)) return refuse("EXPIRED");

  const amountUnits = toUnits(reward.price) * quantity;
  if (run.spentUnits + amountUnits > toUnits(start.memberBalance)) return refuse("INSUFFICIENT_BALANCE", amountUnits);
  if (start.pendingApproval || run.approvalRequested) return refuse("APPROVAL_PENDING", amountUnits);

  // Summed over the run, so splitting one purchase into smaller calls does not get under a limit.
  const triggers = [];
  if (run.spentUnits + amountUnits > toUnits(policy.perRequest)) triggers.push("per_request");
  if (toUnits(start.spentToday) + run.spentUnits + amountUnits > toUnits(policy.daily)) triggers.push("daily");
  if (run.spentUnits + amountUnits > toUnits(start.budgetLeft)) triggers.push("budget");

  if (triggers.length) return { decision: "approval_requested", code: "ABOVE_LIMIT", amountUnits, triggers };
  return { decision: "redeemed", code: "WITHIN_LIMITS", amountUnits, triggers };
}
