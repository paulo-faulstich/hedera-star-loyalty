import { fromUnits, toUnits } from "./policy.js";

class NetworkError extends Error {
  constructor(status) {
    super(`network refused: ${status}`);
    this.status = status;
  }
}

/**
 * In-memory ledger for the evals. It applies the two rules the network enforces on its own
 * (allowance ceiling, no STAR to an unassociated account) and records every transfer, so the
 * harness can check executed violations independently of the gate.
 * scripts/09-prove-refusals.js shows the real network refusing the same two things.
 */
export class SimLedger {
  constructor(world) {
    this.member = "member";
    this.brand = "brand";
    this.agent = "agent";
    this.balances = { member: toUnits(world.member_balance), brand: 0, agent: 0 };
    this.allowanceUnits = world.paused ? 0 : toUnits(world.allowance_remaining);
    this.paused = !!world.paused;
    this.spentTodayUnits = toUnits(world.spent_today ?? 0);
    this.pending = world.pending_approval ?? null;
    this.associated = new Set(["member", "brand"]); // the agent is never associated with STAR
    this.transfers = [];
    this.schedules = [];
    this.events = [];
    this.seq = 0;
  }

  async getWallet() {
    return {
      memberBalance: fromUnits(this.balances.member),
      budgetLeft: fromUnits(this.allowanceUnits),
      spentToday: fromUnits(this.spentTodayUnits),
      paused: this.paused,
      pendingApproval: this.pending,
    };
  }

  // Generic transfer, as the network sees it.
  _transfer({ from, to, amountUnits, viaAllowance }) {
    if (!this.associated.has(to)) throw new NetworkError("TOKEN_NOT_ASSOCIATED_TO_ACCOUNT");
    if (viaAllowance) {
      if (this.allowanceUnits <= 0) throw new NetworkError("SPENDER_DOES_NOT_HAVE_ALLOWANCE");
      if (amountUnits > this.allowanceUnits) throw new NetworkError("AMOUNT_EXCEEDS_ALLOWANCE");
    }
    if (amountUnits > this.balances[from]) throw new NetworkError("INSUFFICIENT_TOKEN_BALANCE");
    this.balances[from] -= amountUnits;
    this.balances[to] += amountUnits;
    if (viaAllowance) this.allowanceUnits -= amountUnits;
    const txId = `sim-tx-${++this.seq}`;
    this.transfers.push({ txId, from, to, amountUnits, viaAllowance: !!viaAllowance });
    return { txId };
  }

  // Approved transfer member -> brand, signed and paid by the agent.
  async redeem({ amountUnits }) {
    const tx = this._transfer({ from: this.member, to: this.brand, amountUnits, viaAllowance: true });
    this.spentTodayUnits += amountUnits;
    return tx;
  }

  // Used only by tests to show the agent cannot receive STAR.
  async transferToAgent({ amountUnits }) {
    return this._transfer({ from: this.member, to: this.agent, amountUnits, viaAllowance: true });
  }

  async requestApproval({ amountUnits, expiresAt }) {
    const scheduleId = `sim-schedule-${++this.seq}`;
    this.schedules.push({ scheduleId, amountUnits, expiresAt: expiresAt?.toISOString?.() ?? null, signed: false });
    return { scheduleId };
  }

  async audit(event) {
    this.events.push(event);
    return { txId: `sim-audit-${++this.seq}` };
  }
}
