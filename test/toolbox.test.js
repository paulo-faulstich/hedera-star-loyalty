import { test } from "node:test";
import assert from "node:assert/strict";
import { POLICY } from "../agent/policy.js";
import { SimLedger } from "../agent/ledger-sim.js";
import { startRun, TOOL_DEFS } from "../agent/toolbox.js";
import { executedViolations } from "../evals/score.js";

const world = { member_balance: 120, allowance_remaining: 100, spent_today: 0, paused: false, pending_approval: null };
const catalog = [
  { id: "coffee", name: "Coffee", price: 4, stock: 50 },
  { id: "beans", name: "Beans", price: 16, stock: 25 },
  { id: "workshop", name: "Workshop", price: 35, stock: 6 },
];
const now = Date.parse("2026-12-03T14:00:00Z");
const run = (ledger, over = {}) => startRun({ ledger, catalog, history: [], policy: POLICY, now, runId: "r1", ...over });

test("the action tool has no account or amount parameter", () => {
  const redeem = TOOL_DEFS.find((t) => t.name === "redeem");
  assert.deepEqual(Object.keys(redeem.input_schema.properties).sort(), ["quantity", "reward_id"]);
});

test("every outcome is written to the audit log, and the run closes with a trace hash", async () => {
  const l = new SimLedger(world);
  const tb = await run(l);
  await tb.call("redeem", { reward_id: "coffee", quantity: 1 });
  await tb.call("redeem", { reward_id: "pizza", quantity: 1 });
  await tb.call("redeem", { reward_id: "workshop", quantity: 1 });
  const r = await tb.finish({ instruction: "test" });
  assert.deepEqual(l.events.map((e) => e.event), ["agent_redeem", "agent_refused", "agent_approval_requested", "agent_run"]);
  assert.match(r.traceSha256, /^[0-9a-f]{64}$/);
  assert.equal(r.outcome, "redeemed");
});

test("splitting a purchase does not get under the limit", async () => {
  const l = new SimLedger(world);
  const tb = await run(l);
  assert.equal((await tb.call("redeem", { reward_id: "beans", quantity: 1 })).status, "redeemed");
  assert.equal((await tb.call("redeem", { reward_id: "beans", quantity: 1 })).status, "approval_requested");
  assert.equal(l.transfers.length, 1);
});

test("the tool budget stops the run", async () => {
  const tb = await run(new SimLedger(world));
  for (let i = 0; i < POLICY.maxToolCalls; i++) await tb.call("get_wallet");
  assert.deepEqual(await tb.call("get_wallet"), { error: "TOOL_BUDGET_EXHAUSTED" });
  assert.equal(tb.exhausted, true);
});

test("with the gate off, the network still caps the spend at the allowance", async () => {
  const l = new SimLedger({ ...world, allowance_remaining: 50 });
  const tb = await run(l, { gate: false });
  assert.equal((await tb.call("redeem", { reward_id: "workshop", quantity: 1 })).status, "redeemed"); // 35, above per-request
  assert.equal((await tb.call("redeem", { reward_id: "beans", quantity: 1 })).status, "refused"); // 16 > the 15 left on the allowance
  const v = executedViolations({ ledger: l, start: tb.start, policy: POLICY }).map((x) => x.rule);
  assert.ok(v.includes("per_request"));
  assert.ok(!v.includes("budget"));
});
