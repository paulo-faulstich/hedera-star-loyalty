import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveState, delegationInfo } from "../agent/audit-state.js";

const now = Date.parse("2026-12-03T14:00:00Z");
const at = (iso) => Date.parse(iso);
const A = "0.0.1";

test("state is rebuilt from the audit events", () => {
  const events = [
    { event: "reward", consensus_ms: at("2026-12-01T10:00:00Z") }, // dashboard event, ignored
    { event: "agent_delegation", action: "granted", agent: A, consensus_ms: at("2026-12-01T10:00:00Z") },
    { event: "agent_redeem", agent: A, reward_id: "coffee", quantity: 1, amount: 4, consensus_ms: at("2026-12-02T23:59:00Z") },
    { event: "agent_redeem", agent: A, reward_id: "beans", quantity: 1, amount: 16, consensus_ms: at("2026-12-03T09:00:00Z") },
    { event: "agent_redeem", agent: "0.0.other", reward_id: "mug", quantity: 1, amount: 12, consensus_ms: at("2026-12-03T09:30:00Z") },
    { event: "agent_approval_requested", agent: A, schedule_id: "0.0.9", reward_id: "workshop", amount: 35, expires_at: "2026-12-03T14:20:00Z", consensus_ms: at("2026-12-03T13:50:00Z") },
  ];
  const s = deriveState(events, { now, agent: A });
  assert.equal(s.paused, false);
  assert.equal(s.spentToday, 16); // yesterday's coffee and the other agent's mug do not count
  assert.equal(s.pendingApproval.schedule_id, "0.0.9");
  assert.equal(s.history.length, 2);
});

test("a resolved or expired approval is no longer pending", () => {
  const req = (id, exp) => ({ event: "agent_approval_requested", agent: A, schedule_id: id, amount: 30, expires_at: exp, consensus_ms: at("2026-12-03T13:00:00Z") });
  const s = deriveState(
    [
      req("0.0.1", "2026-12-03T13:30:00Z"),
      req("0.0.2", "2026-12-03T15:00:00Z"),
      { event: "agent_approval_resolved", agent: A, schedule_id: "0.0.2", result: "signed", consensus_ms: at("2026-12-03T13:10:00Z") },
    ],
    { now, agent: A },
  );
  assert.equal(s.pendingApproval, null);
});

test("pause and revoke stop the agent; a later grant resumes it", () => {
  const d = (action, iso) => ({ event: "agent_delegation", action, agent: A, consensus_ms: at(iso) });
  assert.equal(deriveState([d("granted", "2026-12-01T00:00:00Z"), d("paused", "2026-12-02T00:00:00Z")], { now, agent: A }).paused, true);
  assert.equal(deriveState([d("revoked", "2026-12-01T00:00:00Z"), d("granted", "2026-12-02T00:00:00Z")], { now, agent: A }).paused, false);
});

test("delegation status and the budget a resume restores", () => {
  const d = (action, budget, iso) => ({ event: "agent_delegation", action, budget, agent: A, consensus_ms: at(iso) });
  const r = (amount, iso) => ({ event: "agent_redeem", agent: A, reward_id: "x", quantity: 1, amount, consensus_ms: at(iso) });

  assert.equal(delegationInfo([], { agent: A }).status, "none");

  const active = [d("granted", 100, "2026-12-01T00:00:00Z"), r(4, "2026-12-01T01:00:00Z"), r(16, "2026-12-01T02:00:00Z")];
  assert.deepEqual(delegationInfo(active, { agent: A }), { status: "active", budget: 100, resumeBudget: 0, since: at("2026-12-01T00:00:00Z") });

  const paused = [...active, d("paused", 0, "2026-12-02T00:00:00Z")];
  const p = delegationInfo(paused, { agent: A });
  assert.equal(p.status, "paused");
  assert.equal(p.budget, 100);
  assert.equal(p.resumeBudget, 80); // 100 granted, 20 redeemed before the pause

  const resumed = [...paused, d("granted", 80, "2026-12-02T01:00:00Z"), r(5, "2026-12-02T02:00:00Z"), d("paused", 0, "2026-12-02T03:00:00Z")];
  assert.equal(delegationInfo(resumed, { agent: A }).resumeBudget, 75);

  const revoked = [...paused, d("revoked", 0, "2026-12-03T00:00:00Z")];
  assert.deepEqual(delegationInfo(revoked, { agent: A }), { status: "revoked", budget: 0, resumeBudget: 0, since: at("2026-12-03T00:00:00Z") });
});
