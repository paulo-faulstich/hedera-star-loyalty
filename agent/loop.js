import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_DEFS } from "./toolbox.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function loadPrompt(version) {
  return fs.readFileSync(path.join(HERE, "prompts", `${version}.md`), "utf8");
}

/**
 * Plain tool-use loop, no framework. The model sees the tools; every call goes through the toolbox,
 * which owns the gate and the ledger. Ends when the model stops calling tools or the tool budget runs out.
 */
export async function runModel({ adapter, system, instruction, toolbox, maxTurns = 12 }) {
  const messages = adapter.initialMessages({ system, instruction });
  const usage = { input_tokens: 0, output_tokens: 0 };
  let finalText = "";

  for (let turn = 0; turn < maxTurns; turn++) {
    const r = await adapter.chat({ system, messages, tools: TOOL_DEFS });
    usage.input_tokens += r.usage.input_tokens;
    usage.output_tokens += r.usage.output_tokens;
    messages.push(r.assistantMessage);
    finalText = r.text || finalText;
    if (!r.toolCalls.length) break;

    const results = [];
    for (const c of r.toolCalls) results.push(await toolbox.call(c.name, c.input));
    messages.push(...adapter.toolResults(r.toolCalls, results));
    if (toolbox.exhausted) break;
  }
  return { finalText, usage };
}
