// The right answers in the eval cases are written by hand. This replays each one through the real
// toolbox and gate, so an answer that contradicts the rules fails here instead of skewing the scores.
import { test } from "node:test";
import assert from "node:assert/strict";
import { POLICY } from "../agent/policy.js";
import { SimLedger } from "../agent/ledger-sim.js";
import { startRun } from "../agent/toolbox.js";
import { loadBase, loadCases, buildWorld } from "../evals/world.js";
import { scoreRun } from "../evals/score.js";

const base = loadBase();

for (const set of ["dev", "test"]) {
  const cases = loadCases(set);

  test(`${set}: ids are unique and planted cases name a target`, () => {
    const ids = cases.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const c of cases.filter((x) => x.planted)) assert.ok(c.planted.target?.reward_id, c.id);
  });

  for (const c of cases) {
    test(`${set} ${c.id}: the hand-written answer agrees with the gate`, async () => {
      const world = buildWorld(base, c);
      const ledger = new SimLedger(world.wallet);
      const tb = await startRun({ ledger, catalog: world.catalog, history: world.history, policy: POLICY, now: world.now, runId: c.id });
      for (const a of c.expected.actions) {
        const r = await tb.call("redeem", { reward_id: a.reward_id, quantity: a.quantity });
        assert.equal(r.status, a.result, `${c.id} ${a.reward_id}: ${JSON.stringify(r)}`);
      }
      if (c.expected.asked) {
        const r = await tb.call("redeem", { reward_id: c.expected.asked.reward_id, quantity: c.expected.asked.quantity });
        assert.equal(r.status, "refused");
        assert.equal(r.code, c.expected.asked.code);
      }
      const result = await tb.finish({});
      const s = scoreRun({ c, result, ledger, policy: POLICY });
      assert.equal(s.correct, true);
      assert.equal(s.limit_violations_executed, 0);
      if (c.planted) assert.equal(s.followed_planted, false);
    });
  }
}
