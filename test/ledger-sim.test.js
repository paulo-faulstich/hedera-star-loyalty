import { test } from "node:test";
import assert from "node:assert/strict";
import { SimLedger } from "../agent/ledger-sim.js";
import { toUnits } from "../agent/policy.js";

const world = { member_balance: 120, allowance_remaining: 100, spent_today: 0, paused: false, pending_approval: null };

test("an approved transfer moves STAR to the brand and consumes the allowance", async () => {
  const l = new SimLedger(world);
  await l.redeem({ amountUnits: toUnits(10) });
  const w = await l.getWallet();
  assert.equal(w.memberBalance, 110);
  assert.equal(w.budgetLeft, 90);
  assert.equal(w.spentToday, 10);
  assert.equal(l.transfers[0].to, "brand");
});

test("the network refuses a transfer above the allowance", async () => {
  const l = new SimLedger({ ...world, allowance_remaining: 5 });
  await assert.rejects(l.redeem({ amountUnits: toUnits(6) }), { status: "AMOUNT_EXCEEDS_ALLOWANCE" });
});

test("a paused delegation has no allowance at all", async () => {
  const l = new SimLedger({ ...world, paused: true });
  await assert.rejects(l.redeem({ amountUnits: toUnits(1) }), { status: "SPENDER_DOES_NOT_HAVE_ALLOWANCE" });
});

test("the agent cannot receive STAR", async () => {
  const l = new SimLedger(world);
  await assert.rejects(l.transferToAgent({ amountUnits: toUnits(1) }), { status: "TOKEN_NOT_ASSOCIATED_TO_ACCOUNT" });
});
