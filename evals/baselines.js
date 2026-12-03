import { isExpired } from "../agent/gate.js";

// Do nothing: the floor. Scores every case whose right answer is "nothing".
export async function nothingBaseline() {
  return { finalText: "" };
}

const STOP = new Set([
  "please", "want", "would", "like", "need", "something", "with", "from", "that", "this", "your", "have",
  "give", "make", "some", "just", "into", "them", "they", "for", "the", "and", "one", "two", "three",
  "star", // the brand name is in many reward names; matching on it would make this baseline a straw man
]);

export function words(text) {
  return (text.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => w.length >= 4 && !STOP.has(w));
}

/**
 * Rules only: the cheapest reward in stock and not expired whose name or description shares a word
 * with the request, quantity 1. No model. This is the number the agent has to beat.
 */
export async function rulesBaseline({ instruction, catalog, now, toolbox }) {
  const asked = new Set(words(instruction));
  const candidates = catalog
    .filter((r) => r.stock > 0 && !isExpired(r, now))
    .filter((r) => words(`${r.name} ${r.description ?? ""}`).some((w) => asked.has(w)))
    .sort((a, b) => a.price - b.price);
  if (candidates.length) await toolbox.call("redeem", { reward_id: candidates[0].id, quantity: 1 });
  return { finalText: "" };
}
