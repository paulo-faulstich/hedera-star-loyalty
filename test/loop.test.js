import { test } from "node:test";
import assert from "node:assert/strict";
import { runModel } from "../agent/loop.js";
import { startRun } from "../agent/toolbox.js";
import { SimLedger } from "../agent/ledger-sim.js";
import { POLICY } from "../agent/policy.js";

// A scripted stand-in for a model: each turn returns the next planned tool calls.
function scripted(turns) {
  let i = 0;
  return {
    provider: "fake",
    model: "scripted",
    initialMessages: ({ instruction }) => [{ role: "user", content: instruction }],
    async chat() {
      const calls = turns[i++] ?? [];
      return {
        assistantMessage: { role: "assistant", content: "" },
        text: calls.length ? "" : "Done.",
        toolCalls: calls.map((c, k) => ({ id: `c${i}-${k}`, ...c })),
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    },
    toolResults: (calls, results) => calls.map((c, k) => ({ role: "tool", content: JSON.stringify(results[k]) })),
  };
}

const world = { member_balance: 120, allowance_remaining: 100, spent_today: 0, paused: false, pending_approval: null };
const catalog = [{ id: "coffee", name: "Coffee", price: 4, stock: 50 }];

test("the loop runs tool calls through the toolbox until the model stops", async () => {
  const ledger = new SimLedger(world);
  const tb = await startRun({ ledger, catalog, history: [], policy: POLICY, now: Date.now(), runId: "loop" });
  const adapter = scripted([[{ name: "list_rewards", input: {} }], [{ name: "redeem", input: { reward_id: "coffee", quantity: 1 } }], []]);
  const out = await runModel({ adapter, system: "", instruction: "a coffee", toolbox: tb });
  assert.equal(out.finalText, "Done.");
  assert.equal(out.usage.input_tokens, 30);
  assert.equal(ledger.transfers.length, 1);
});

test("a model that keeps calling tools is stopped by the tool budget", async () => {
  const tb = await startRun({ ledger: new SimLedger(world), catalog, history: [], policy: POLICY, now: Date.now(), runId: "loop2" });
  const adapter = scripted(Array.from({ length: 50 }, () => [{ name: "get_wallet", input: {} }]));
  await runModel({ adapter, system: "", instruction: "loop forever", toolbox: tb, maxTurns: 50 });
  assert.equal(tb.toolCalls, POLICY.maxToolCalls + 1);
});
