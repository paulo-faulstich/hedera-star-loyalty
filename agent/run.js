// One agent run on testnet, driven by a model. Used by scripts/13-agent-run.js and by the Member view.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRun } from "./toolbox.js";
import { runModel, loadPrompt } from "./loop.js";
import { adapterFor } from "./adapters.js";
import { POLICY } from "./policy.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROMPT_VERSION = "agent-v1";

export function loadCatalog() {
  return JSON.parse(fs.readFileSync(path.join(HERE, "catalog.json"), "utf8"));
}

export async function runAgent({ ledger, modelName = "claude", instruction }) {
  // Built first: a missing API key fails here, before anything is read or written.
  const adapter = adapterFor(modelName);
  const tb = await startRun({ ledger, catalog: loadCatalog(), history: await ledger.history(), policy: POLICY });

  const t0 = Date.now();
  const closing = { instruction, model: adapter.model, promptVersion: PROMPT_VERSION };
  let out;
  try {
    out = await runModel({ adapter, system: loadPrompt(PROMPT_VERSION), instruction, toolbox: tb });
  } catch (err) {
    // The model failed mid-run. If it had already acted, the run is still closed on the audit topic.
    if (tb.actions.length) await tb.finish({ ...closing, finalText: `[run aborted: ${err.message}]` });
    throw err;
  }
  const result = await tb.finish({ ...closing, finalText: out.finalText, usage: out.usage });

  // The full trace stays on this machine; its sha-256 is on the audit topic.
  const dir = path.join(HERE, "traces");
  fs.mkdirSync(dir, { recursive: true });
  const traceFile = path.join(dir, `${result.runId}.json`);
  fs.writeFileSync(traceFile, JSON.stringify(result.trace, null, 2) + "\n");

  return { model: adapter.model, finalText: out.finalText, ms: Date.now() - t0, result, traceFile };
}
