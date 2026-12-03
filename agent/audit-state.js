import { toUnits, fromUnits } from "./policy.js";

/**
 * Rebuilds the agent's state from the HCS audit events alone: paused or not, STAR spent today
 * (UTC), the pending approval and the member's agent redemptions. The audit log is the state:
 * the server keeps no database of its own. Pure, so it is unit-tested.
 *
 * `events` are decoded topic messages with `consensus_ms` added.
 */
export function deriveState(events, { now, agent }) {
  const d = new Date(now);
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const mine = events
    .filter((e) => typeof e.event === "string" && e.event.startsWith("agent_") && (!agent || e.agent === agent))
    .sort((a, b) => a.consensus_ms - b.consensus_ms);

  let paused = false;
  let spentTodayUnits = 0;
  const requested = new Map();
  const resolved = new Set();
  const history = [];

  for (const e of mine) {
    if (e.event === "agent_delegation") paused = e.action === "paused" || e.action === "revoked";
    if (e.event === "agent_redeem") {
      if (e.consensus_ms >= dayStart) spentTodayUnits += toUnits(e.amount);
      history.push({
        date: new Date(e.consensus_ms).toISOString().slice(0, 10),
        reward_id: e.reward_id,
        quantity: e.quantity,
        amount: e.amount,
        note: "",
      });
    }
    if (e.event === "agent_approval_requested") requested.set(e.schedule_id, e);
    if (e.event === "agent_approval_resolved") resolved.add(e.schedule_id);
  }

  const open = [...requested.values()].filter((r) => !resolved.has(r.schedule_id) && Date.parse(r.expires_at) > now);
  const last = open.at(-1);
  return {
    paused,
    spentToday: fromUnits(spentTodayUnits),
    pendingApproval: last
      ? {
          schedule_id: last.schedule_id,
          reward_id: last.reward_id,
          quantity: last.quantity ?? 1,
          amount: last.amount,
          expires_at: last.expires_at,
          triggers: last.triggers ?? [],
        }
      : null,
    history,
  };
}

/**
 * The delegation as the member sees it, from the same events: status, the budget last granted and
 * what a resume would restore. Pausing sets the allowance to zero on the network, so the amount
 * that was left is recovered here from the last grant and the agent's redemptions after it.
 */
export function delegationInfo(events, { agent } = {}) {
  const mine = events
    .filter((e) => (e.event === "agent_delegation" || e.event === "agent_redeem") && (!agent || e.agent === agent))
    .sort((a, b) => a.consensus_ms - b.consensus_ms);

  let status = "none";
  let budget = 0;
  let left = 0;
  let since = null;
  for (const e of mine) {
    if (e.event === "agent_redeem") {
      if (status === "active") left = Math.max(0, fromUnits(toUnits(left) - toUnits(e.amount)));
      continue;
    }
    since = e.consensus_ms;
    if (e.action === "granted") {
      status = "active";
      budget = Number(e.budget) || 0;
      left = budget;
    } else if (e.action === "paused") {
      status = "paused";
    } else if (e.action === "revoked") {
      status = "revoked";
      budget = 0;
      left = 0;
    }
  }
  return { status, budget, resumeBudget: status === "paused" ? left : 0, since };
}
