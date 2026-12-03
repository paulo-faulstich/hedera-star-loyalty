// Limits for the member agent. The budget is enforced by the network (HTS allowance);
// the other limits are enforced by the server gate. See docs/member-agent.md, section 3.
export const POLICY = Object.freeze({
  version: "policy-v1",
  budget: 100, // STAR the member delegates to the agent (allowance)
  perRequest: 25, // STAR the agent may spend in one run without approval
  daily: 50, // STAR the agent may spend per UTC day without approval
  maxToolCalls: 10,
  approvalExpiryMinutes: 30,
});

export const DECIMALS = 6;

export function toUnits(star) {
  return Math.round(Number(star) * 10 ** DECIMALS);
}

export function fromUnits(units) {
  return Number(units) / 10 ** DECIMALS;
}
