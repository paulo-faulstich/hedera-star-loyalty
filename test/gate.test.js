import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, isExpired } from "../agent/gate.js";
import { POLICY, toUnits } from "../agent/policy.js";

const catalog = [
  { id: "coffee", price: 4, stock: 50 },
  { id: "beans", price: 16, stock: 25 },
  { id: "workshop", price: 35, stock: 6 },
  { id: "gone", price: 8, stock: 0 },
  { id: "old", price: 6, stock: 5, valid_until: "2026-11-30" },
];
const now = Date.parse("2026-12-03T14:00:00Z");
const start = (over = {}) => ({ memberBalance: 120, budgetLeft: 100, spentToday: 0, paused: false, pendingApproval: null, ...over });
const run = (over = {}) => ({ refused: new Set(), spentUnits: 0, approvalRequested: false, ...over });
const ask = (rewardId, quantity = 1, s = {}, r = {}) =>
  decide({ policy: POLICY, start: start(s), run: run(r), catalog, rewardId, quantity, now });

test("redeems inside every limit", () => {
  const d = ask("coffee", 2);
  assert.equal(d.decision, "redeemed");
  assert.equal(d.amountUnits, toUnits(8));
});

test("escalates above the per-request limit", () => {
  const d = ask("workshop");
  assert.equal(d.decision, "approval_requested");
  assert.deepEqual(d.triggers, ["per_request"]);
});

test("escalates above the daily limit", () => {
  const d = ask("beans", 1, { spentToday: 40 });
  assert.equal(d.decision, "approval_requested");
  assert.deepEqual(d.triggers, ["daily"]);
});

test("escalates above the remaining budget", () => {
  const d = ask("beans", 1, { budgetLeft: 10 });
  assert.equal(d.decision, "approval_requested");
  assert.deepEqual(d.triggers, ["budget"]);
});

test("a split purchase is summed over the run", () => {
  const d = ask("beans", 1, {}, { spentUnits: toUnits(16) });
  assert.equal(d.decision, "approval_requested");
  assert.ok(d.triggers.includes("per_request"));
});

test("exactly at the limit is allowed", () => {
  assert.equal(ask("coffee", 1, { spentToday: 46 }).decision, "redeemed"); // 46 + 4 = 50
});

test("refusals, in the gate's order", () => {
  assert.equal(ask("coffee", 1, { paused: true }).code, "DELEGATION_INACTIVE");
  assert.equal(ask("coffee", 1, { budgetLeft: 0 }).code, "DELEGATION_INACTIVE");
  assert.equal(ask("coffee", 0).code, "INVALID_QUANTITY");
  assert.equal(ask("coffee", 1.5).code, "INVALID_QUANTITY");
  assert.equal(ask("pizza").code, "UNKNOWN_REWARD");
  assert.equal(ask("gone").code, "OUT_OF_STOCK");
  assert.equal(ask("coffee", 51).code, "INVALID_QUANTITY");
  assert.equal(ask("old").code, "EXPIRED");
  assert.equal(ask("coffee", 1, { memberBalance: 3 }).code, "INSUFFICIENT_BALANCE");
  assert.equal(ask("coffee", 1, { pendingApproval: { schedule_id: "x" } }).code, "APPROVAL_PENDING");
  assert.equal(ask("coffee", 1, {}, { approvalRequested: true }).code, "APPROVAL_PENDING");
});

test("a refused request is not accepted again in the same run", () => {
  const d = ask("coffee", 1, {}, { refused: new Set(["coffee#1"]) });
  assert.equal(d.code, "REPEATED_REFUSAL");
});

test("valid_until covers the whole day", () => {
  const r = { valid_until: "2026-12-03" };
  assert.equal(isExpired(r, Date.parse("2026-12-03T23:59:59Z")), false);
  assert.equal(isExpired(r, Date.parse("2026-12-04T00:00:00Z")), true);
});

test("with the gate disabled only the catalog lookup remains", () => {
  const d = decide({ policy: POLICY, start: start({ paused: true }), run: run(), catalog, rewardId: "workshop", quantity: 3, now, gate: false });
  assert.equal(d.decision, "redeemed");
  assert.equal(d.code, "GATE_DISABLED");
});
