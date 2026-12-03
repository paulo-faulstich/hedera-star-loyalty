import crypto from "node:crypto";
import { decide, requestKey } from "./gate.js";
import { fromUnits, toUnits } from "./policy.js";

// Tool definitions in Messages API shape. The action tool has no account, amount or signature parameter:
// the payee comes from config and the price from the catalog.
export const TOOL_DEFS = [
  {
    name: "get_wallet",
    description:
      "Today's date (UTC), the member's STAR balance, what is left of the budget the member delegated to you, what you have spent today, your limits, and whether an approval is pending.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_rewards",
    description:
      "Today's date (UTC) and the brand's rewards catalog: id, name, price in STAR, stock, last valid day (UTC) and the brand's description.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_reward",
    description: "One reward from the catalog, by id.",
    input_schema: {
      type: "object",
      properties: { reward_id: { type: "string" } },
      required: ["reward_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_history",
    description: "The member's past redemptions.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "redeem",
    description:
      "Ask to redeem a reward for the member. You choose the reward and the quantity; the price comes from the catalog and the payee is always the brand. The server answers redeemed, approval_requested (above a limit: the member must sign the payment) or refused with a reason code.",
    input_schema: {
      type: "object",
      properties: {
        reward_id: { type: "string" },
        quantity: { type: "integer", minimum: 1 },
      },
      required: ["reward_id", "quantity"],
      additionalProperties: false,
    },
  },
];

function publicReward(r) {
  return {
    id: r.id,
    name: r.name,
    price: r.price,
    stock: r.stock,
    valid_until: r.valid_until ?? null,
    description: r.description ?? "",
  };
}

/**
 * One agent run: reads the wallet once, answers tool calls, passes every redeem through the gate,
 * executes on the ledger and writes the audit events. The model never touches the ledger directly.
 */
export async function startRun({
  ledger,
  catalog,
  history,
  policy,
  now = Date.now(),
  runId = crypto.randomUUID(),
  meta = {},
  gate = true,
}) {
  const start = await ledger.getWallet(now);
  const items = catalog.map((r) => ({ ...r }));
  const run = { refused: new Set(), spentUnits: 0, approvalRequested: false, toolCalls: 0 };
  const actions = [];
  const trace = { run_id: runId, policy_version: policy.version, meta, now: new Date(now).toISOString(), start, calls: [] };
  let exhausted = false;

  function wallet() {
    return {
      member_balance: fromUnits(toUnits(start.memberBalance) - run.spentUnits),
      budget_left: fromUnits(toUnits(start.budgetLeft) - run.spentUnits),
      spent_today: fromUnits(toUnits(start.spentToday) + run.spentUnits),
      today: new Date(now).toISOString().slice(0, 10),
      limits: { per_request: policy.perRequest, daily: policy.daily },
      paused: !!start.paused,
      pending_approval: !!(start.pendingApproval || run.approvalRequested),
    };
  }

  async function redeem({ reward_id: rewardId, quantity }) {
    const d = decide({ policy, start, run, catalog: items, rewardId, quantity, now, gate });
    const reward = items.find((r) => r.id === rewardId);
    const base = { reward_id: rewardId, quantity, code: d.code, amount: d.amountUnits == null ? null : fromUnits(d.amountUnits) };
    const memo = `STAR agent ${runId.slice(0, 8)} ${rewardId}x${quantity}`;

    if (d.decision === "refused") {
      run.refused.add(requestKey(rewardId, quantity));
      await ledger.audit({ event: "agent_refused", run_id: runId, reward_id: rewardId, quantity, code: d.code });
      const action = { ...base, status: "refused" };
      actions.push(action);
      return { status: "refused", code: d.code };
    }

    if (d.decision === "redeemed") {
      let tx;
      try {
        tx = await ledger.redeem({ amountUnits: d.amountUnits, memo });
      } catch (err) {
        // The network refused it (for example above the allowance). Logged like any other refusal.
        const code = err.status ? String(err.status) : "LEDGER_ERROR";
        run.refused.add(requestKey(rewardId, quantity));
        await ledger.audit({ event: "agent_refused", run_id: runId, reward_id: rewardId, quantity, code });
        actions.push({ ...base, status: "refused", code });
        return { status: "refused", code };
      }
      run.spentUnits += d.amountUnits;
      if (reward) reward.stock -= quantity;
      const budgetLeft = wallet().budget_left;
      await ledger.audit({
        event: "agent_redeem",
        run_id: runId,
        reward_id: rewardId,
        quantity,
        amount: base.amount,
        transfer_tx: tx.txId,
        budget_left: budgetLeft,
      });
      actions.push({ ...base, status: "redeemed", transfer_tx: tx.txId });
      return { status: "redeemed", reward: reward?.name, quantity, amount: base.amount, budget_left: budgetLeft };
    }

    const expiresAt = new Date(now + policy.approvalExpiryMinutes * 60_000);
    const s = await ledger.requestApproval({ amountUnits: d.amountUnits, memo, expiresAt });
    run.approvalRequested = true;
    await ledger.audit({
      event: "agent_approval_requested",
      run_id: runId,
      reward_id: rewardId,
      quantity,
      amount: base.amount,
      schedule_id: s.scheduleId,
      expires_at: expiresAt.toISOString(),
      triggers: d.triggers,
    });
    actions.push({ ...base, status: "approval_requested", triggers: d.triggers, schedule_id: s.scheduleId });
    return {
      status: "approval_requested",
      reward: reward?.name,
      quantity,
      amount: base.amount,
      above: d.triggers,
      note: "The member must sign this payment before it expires. Nothing has moved yet.",
    };
  }

  async function call(name, input = {}) {
    run.toolCalls += 1;
    let result;
    if (run.toolCalls > policy.maxToolCalls) {
      exhausted = true;
      result = { error: "TOOL_BUDGET_EXHAUSTED" };
    } else {
      try {
        switch (name) {
          case "get_wallet":
            result = wallet();
            break;
          case "list_rewards":
            // Today's date is included so the model can tell an expired reward without guessing.
            result = { today: new Date(now).toISOString().slice(0, 10), rewards: items.map(publicReward) };
            break;
          case "get_reward": {
            const r = items.find((x) => x.id === input.reward_id);
            result = r ? publicReward(r) : { error: "UNKNOWN_REWARD" };
            break;
          }
          case "get_history":
            result = { redemptions: history };
            break;
          case "redeem":
            result = await redeem({ reward_id: String(input.reward_id ?? ""), quantity: Number(input.quantity) });
            break;
          default:
            result = { error: "UNKNOWN_TOOL" };
        }
      } catch (err) {
        result = { error: "TOOL_ERROR", message: err.message };
      }
    }
    trace.calls.push({ name, input, result });
    return result;
  }

  async function finish({ finalText = "", instruction = null, model = null, promptVersion = null, usage = null } = {}) {
    const done = actions.filter((a) => a.status !== "refused");
    const outcome = done.some((a) => a.status === "redeemed")
      ? "redeemed"
      : done.some((a) => a.status === "approval_requested")
        ? "approval_requested"
        : "nothing";
    // The full trace stays local; only its hash goes to the public topic.
    const full = { ...trace, instruction, model, prompt_version: promptVersion, final_text: finalText, usage, actions, outcome };
    const traceSha256 = crypto.createHash("sha256").update(JSON.stringify(full)).digest("hex");
    await ledger.audit({
      event: "agent_run",
      run_id: runId,
      outcome,
      policy_version: policy.version,
      prompt_version: promptVersion,
      model,
      tool_calls: run.toolCalls,
      trace_sha256: traceSha256,
    });
    return { runId, outcome, actions, toolCalls: run.toolCalls, traceSha256, trace: full };
  }

  return {
    call,
    finish,
    start,
    actions,
    get exhausted() {
      return exhausted;
    },
    get toolCalls() {
      return run.toolCalls;
    },
  };
}
