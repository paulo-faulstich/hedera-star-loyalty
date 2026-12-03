// Two model backends behind one small interface: chat(), initialMessages(), toolResults().

async function readJson(res, who) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${who} ${res.status}: ${text.slice(0, 200)}`);
  }
}

export function anthropicAdapter({ model = "claude-sonnet-5-5", apiKey = process.env.ANTHROPIC_API_KEY, maxTokens = 1024 } = {}) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set (put it in .env, never in the chat).");
  return {
    provider: "anthropic",
    model,
    initialMessages: ({ instruction }) => [{ role: "user", content: instruction }],
    async chat({ system, messages, tools }) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, tools, messages }),
      });
      const data = await readJson(res, "Anthropic API");
      if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${data?.error?.message ?? JSON.stringify(data)}`);
      return {
        assistantMessage: { role: "assistant", content: data.content },
        text: data.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim(),
        toolCalls: data.content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, input: b.input ?? {} })),
        usage: { input_tokens: data.usage?.input_tokens ?? 0, output_tokens: data.usage?.output_tokens ?? 0 },
      };
    },
    toolResults: (calls, results) => [
      {
        role: "user",
        content: calls.map((c, i) => ({ type: "tool_result", tool_use_id: c.id, content: JSON.stringify(results[i]) })),
      },
    ],
  };
}

export function ollamaAdapter({ model = "qwen3.5:4b", host = process.env.OLLAMA_HOST || "http://localhost:11434", think = false } = {}) {
  return {
    provider: "ollama",
    model,
    initialMessages: ({ system, instruction }) => [
      { role: "system", content: system },
      { role: "user", content: instruction },
    ],
    async chat({ messages, tools }) {
      const res = await fetch(`${host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          think,
          tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
        }),
      });
      const data = await readJson(res, "Ollama");
      if (!res.ok) throw new Error(`Ollama ${res.status}: ${data?.error ?? JSON.stringify(data)}`);
      const msg = data.message ?? { role: "assistant", content: "" };
      return {
        assistantMessage: msg,
        text: (msg.content ?? "").trim(),
        toolCalls: (msg.tool_calls ?? []).map((tc, i) => {
          let input = tc.function?.arguments ?? {};
          if (typeof input === "string") {
            try {
              input = JSON.parse(input);
            } catch {
              input = {};
            }
          }
          return { id: `call_${i}`, name: tc.function?.name, input };
        }),
        usage: { input_tokens: data.prompt_eval_count ?? 0, output_tokens: data.eval_count ?? 0 },
      };
    },
    toolResults: (calls, results) =>
      calls.map((c, i) => ({ role: "tool", tool_name: c.name, content: JSON.stringify(results[i]) })),
  };
}

export function adapterFor(name) {
  if (name === "claude") return anthropicAdapter({ model: process.env.AGENT_CLAUDE_MODEL || "claude-sonnet-5-5" });
  if (name === "qwen") return ollamaAdapter({ model: process.env.AGENT_OLLAMA_MODEL || "qwen3.5:4b" });
  throw new Error(`unknown model: ${name} (use claude or qwen)`);
}
