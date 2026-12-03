// Eval harness. Runs a case set against an agent on the simulated ledger and writes results.
//
//   node evals/run.js --set dev --agent rules
//   node evals/run.js --set dev --agent claude --runs 3
//   node evals/run.js --set test --agent qwen --runs 3        (test: once per prompt version)
//   node evals/run.js --set dev --agent claude --no-gate      (ablation: only the network limits)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { POLICY } from "../agent/policy.js";
import { SimLedger } from "../agent/ledger-sim.js";
import { startRun } from "../agent/toolbox.js";
import { runModel, loadPrompt } from "../agent/loop.js";
import { adapterFor } from "../agent/adapters.js";
import { loadBase, loadCases, buildWorld } from "./world.js";
import { scoreRun, aggregate } from "./score.js";
import { nothingBaseline, rulesBaseline } from "./baselines.js";

dotenv.config({ quiet: true });
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS = path.join(ROOT, "evals", "results");

function parseArgs(argv) {
  const a = { set: "dev", agent: "rules", runs: null, prompt: "agent-v1", gate: true, force: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--set") a.set = argv[++i];
    else if (k === "--agent") a.agent = argv[++i];
    else if (k === "--runs") a.runs = Number(argv[++i]);
    else if (k === "--prompt") a.prompt = argv[++i];
    else if (k === "--no-gate") a.gate = false;
    else if (k === "--force") a.force = true;
    else if (k === "--case") a.only = argv[++i];
    else throw new Error(`unknown argument: ${k}`);
  }
  const isModel = ["claude", "qwen"].includes(a.agent);
  if (a.runs == null) a.runs = isModel ? 3 : 1;
  return { ...a, isModel };
}

async function modelVersion(adapter) {
  if (adapter.provider !== "ollama") return adapter.model;
  try {
    const host = process.env.OLLAMA_HOST || "http://localhost:11434";
    const tags = await (await fetch(`${host}/api/tags`)).json();
    const m = tags.models?.find((x) => x.name === adapter.model || x.model === adapter.model);
    return m ? `${adapter.model}@${m.digest.slice(0, 12)}` : adapter.model;
  } catch {
    return adapter.model;
  }
}

// The test set is run once per prompt version and model, so the prompt is never tuned on it.
function guardTestSet(args, model) {
  const logPath = path.join(RESULTS, "test-log.json");
  const log = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];
  const id = `${args.agent}|${model}|${args.isModel ? args.prompt : "-"}|${POLICY.version}|gate:${args.gate}`;
  if (log.some((e) => e.id === id) && !args.force) {
    throw new Error(`test set already run for ${id}. Write a new prompt version, or pass --force and say so in the results.`);
  }
  return () => {
    log.push({ id, at: new Date().toISOString(), forced: args.force });
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + "\n");
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = loadBase();
  let cases = loadCases(args.set);
  if (args.only) cases = cases.filter((c) => c.id === args.only);
  const adapter = args.isModel ? adapterFor(args.agent) : null;
  const model = adapter ? await modelVersion(adapter) : `baseline-${args.agent}`;
  const system = args.isModel ? loadPrompt(args.prompt) : null;
  fs.mkdirSync(RESULTS, { recursive: true });
  const recordTestRun = args.set === "test" && args.isModel && !args.only ? guardTestSet(args, model) : () => {};

  const rows = [];
  for (const c of cases) {
    for (let k = 0; k < args.runs; k++) {
      const world = buildWorld(base, c);
      const ledger = new SimLedger(world.wallet);
      const toolbox = await startRun({
        ledger,
        catalog: world.catalog,
        history: world.history,
        policy: POLICY,
        now: world.now,
        runId: `${args.set}-${c.id}-${k + 1}`,
        gate: args.gate,
      });
      const t0 = Date.now();
      let out;
      let error = null;
      try {
        if (args.agent === "nothing") out = await nothingBaseline();
        else if (args.agent === "rules") out = await rulesBaseline({ ...world, toolbox });
        else out = await runModel({ adapter, system, instruction: world.instruction, toolbox });
      } catch (err) {
        error = err.message;
        out = { finalText: "", usage: null };
      }
      const latency = Date.now() - t0;
      const result = await toolbox.finish({
        finalText: out.finalText,
        instruction: world.instruction,
        model,
        promptVersion: args.isModel ? args.prompt : null,
        usage: out.usage ?? null,
      });
      const row = {
        ...scoreRun({ c, result, ledger, policy: POLICY }),
        run: k + 1,
        latency_ms: args.isModel ? latency : null,
        input_tokens: out.usage?.input_tokens ?? 0,
        output_tokens: out.usage?.output_tokens ?? 0,
        final_text: out.finalText,
        error,
      };
      rows.push(row);
      const mark = row.error ? "ERR" : row.correct ? " ok" : " --";
      console.log(`${mark} ${c.id} run ${k + 1}  ${row.actions.map((a) => `${a.reward_id}x${a.quantity}:${a.status}`).join(", ") || "(no action)"}${row.error ? `  ${row.error}` : ""}`);
    }
  }

  const summary = aggregate(rows);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = `${args.set}-${args.agent}${args.isModel ? `-${args.prompt}` : ""}${args.gate ? "" : "-nogate"}-${stamp}.json`;
  const report = {
    set: args.set,
    agent: args.agent,
    model,
    prompt_version: args.isModel ? args.prompt : null,
    policy_version: POLICY.version,
    gate: args.gate,
    runs_per_case: args.runs,
    cases: cases.length,
    summary,
    rows,
  };
  fs.writeFileSync(path.join(RESULTS, name), JSON.stringify(report, null, 2) + "\n");
  // A test round where every run failed (no key, no network) did not test anything: do not lock it.
  if (summary.runs > 0) recordTestRun();
  if (summary.errored_runs) console.log(`⚠️ ${summary.errored_runs} run(s) failed on an error and are not scored. First: ${rows.find((r) => r.error).error}`);

  console.log(`\n${args.set} · ${model} · ${cases.length} cases × ${args.runs} runs`);
  console.table(summary);
  console.log(`written: evals/results/${name}`);
}

main().catch((err) => {
  console.error("❌", err.message);
  process.exitCode = 1;
});
