import express from "express";
import {
  TransferTransaction,
  TopicMessageSubmitTransaction,
  MirrorNodeTokenBalanceQuery,
} from "@hiero-ledger/sdk";
import { buildClient, loadKey } from "./lib/client.js";
import { hashscan } from "./lib/hashscan.js";
import { HederaLedger, readAuditEvents, readAllowanceUnits } from "./agent/ledger-hedera.js";
import { deriveState, delegationInfo } from "./agent/audit-state.js";
import { setDelegation, waitForAllowance, signApproval, declineApproval } from "./agent/member.js";
import { runAgent, loadCatalog } from "./agent/run.js";
import { POLICY, fromUnits } from "./agent/policy.js";

const DECIMALS = 6;
const PORT = Number(process.env.PORT) || 7373;

const cfg = {
  operator: process.env.OPERATOR_ID,
  merchant: process.env.MERCHANT_ID,
  customer: process.env.CUSTOMER_ID,
  tokenId: process.env.TOKEN_ID,
  topicId: process.env.TOPIC_ID,
  agent: process.env.AGENT_ID || null,
  mirrorNode: "https://testnet.mirrornode.hedera.com",
};

const required = ["operator", "merchant", "customer", "tokenId", "topicId"];
const missing = required.filter((k) => !cfg[k]);
if (missing.length) {
  console.error(
    `❌ Missing in .env: ${missing.join(", ")}. Run the npm scripts in order first (mint-token, add-fee, etc).`
  );
  process.exit(1);
}

const client = buildClient();
const merchantKey = loadKey("MERCHANT_KEY");
const customerKey = loadKey("CUSTOMER_KEY");

function toUnits(human) {
  return Math.round(Number(human) * 10 ** DECIMALS);
}

function feeArray(record) {
  return (record.assessedCustomFees || []).map((f) => ({
    amount: f.amount.toString(),
    amount_human: Number(f.amount) / 10 ** DECIMALS,
    collector: f.feeCollectorAccountId.toString(),
    token: f.tokenId.toString(),
    effective_payers: (f.payerAccountIds || []).map((id) => id.toString()),
  }));
}

// Mirror node read: returns 0 when the account does not hold the token. It trails consensus by a few seconds.
async function getTokenBalance(accountId) {
  const { balance } = await new MirrorNodeTokenBalanceQuery()
    .setAccountId(accountId)
    .setTokenId(cfg.tokenId)
    .execute(client);
  return BigInt(balance.toString());
}

async function topupOperatorIfNeeded(targetUnits) {
  const balance = await getTokenBalance(cfg.operator);
  if (balance >= BigInt(targetUnits)) return null;
  // Treasury-exempt transfer — pre-funds the operator pool without bleeding fees on the initial supply distribution
  const needed = Number(BigInt(targetUnits) - balance);
  const tx = await (
    await new TransferTransaction()
      .addTokenTransfer(cfg.tokenId, cfg.merchant, -needed)
      .addTokenTransfer(cfg.tokenId, cfg.operator, needed)
      .freezeWith(client)
      .sign(merchantKey)
  ).execute(client);
  await tx.getReceipt(client);
  return tx.transactionId.toString();
}

async function logToTopic(payload) {
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(cfg.topicId)
    .setMessage(JSON.stringify(payload))
    .execute(client);
  await tx.getReceipt(client);
  return tx.transactionId.toString();
}

const app = express();
app.use(express.json());
app.use(express.static("web"));

app.get("/api/config", (req, res) => res.json(cfg));

app.post("/api/reward", async (req, res) => {
  try {
    const human = Number(req.body.amount) || 100;
    if (human <= 0) throw new Error("amount must be positive");
    const amount = toUnits(human);

    const topupTx = await topupOperatorIfNeeded(amount);

    // Operator → Customer. 1% fractional fee → merchant (assessed because neither party is exempt).
    const transferTx = await new TransferTransaction()
      .addTokenTransfer(cfg.tokenId, cfg.operator, -amount)
      .addTokenTransfer(cfg.tokenId, cfg.customer, amount)
      .execute(client);
    const record = await transferTx.getRecord(client);
    const fees = feeArray(record);

    const messageTx = await logToTopic({
      event: "reward",
      from: cfg.operator,
      to: cfg.customer,
      amount_human: human,
      token: cfg.tokenId,
      transfer_tx: transferTx.transactionId.toString(),
      assessed_fees: fees,
      ts: new Date().toISOString(),
    });

    res.json({
      ok: true,
      action: "reward",
      topupTx,
      transferTx: transferTx.transactionId.toString(),
      messageTx,
      assessedFees: fees,
      hashscan: hashscan.tx(transferTx.transactionId.toString()),
    });
  } catch (err) {
    console.error("/api/reward:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/redeem", async (req, res) => {
  try {
    const human = Number(req.body.amount) || 10;
    if (human <= 0) throw new Error("amount must be positive");
    const amount = toUnits(human);

    // Customer → Merchant. No fee is assessed: merchant is both treasury and fee collector, so they are exempt as receiver too.
    const transferTx = await (
      await new TransferTransaction()
        .addTokenTransfer(cfg.tokenId, cfg.customer, -amount)
        .addTokenTransfer(cfg.tokenId, cfg.merchant, amount)
        .freezeWith(client)
        .sign(customerKey)
    ).execute(client);
    const record = await transferTx.getRecord(client);
    const fees = feeArray(record);

    const messageTx = await logToTopic({
      event: "redeem",
      from: cfg.customer,
      to: cfg.merchant,
      amount_human: human,
      token: cfg.tokenId,
      transfer_tx: transferTx.transactionId.toString(),
      assessed_fees: fees,
      ts: new Date().toISOString(),
    });

    res.json({
      ok: true,
      action: "redeem",
      transferTx: transferTx.transactionId.toString(),
      messageTx,
      assessedFees: fees,
      hashscan: hashscan.tx(transferTx.transactionId.toString()),
    });
  } catch (err) {
    console.error("/api/redeem:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------- member agent ----------
// The Member view drives the same code as scripts 10 to 13. The server holds the member's key in this
// prototype (as /api/redeem already does); in production the member's own wallet would sign.
let ledger = null;
try {
  ledger = new HederaLedger();
} catch {
  // No agent account in .env yet (npm run agent:create): the Member view shows the panel as unavailable.
}

const MODELS = () => [
  { id: "claude", label: process.env.AGENT_CLAUDE_MODEL || "claude-sonnet-5-5", available: !!process.env.ANTHROPIC_API_KEY },
  { id: "qwen", label: process.env.AGENT_OLLAMA_MODEL || "qwen3.5:4b", available: true, local: true },
];

// Everything the Member view shows about the agent, rebuilt from the mirror node and the audit topic.
async function agentState() {
  const now = Date.now();
  const [events, allowanceUnits, balance] = await Promise.all([
    readAuditEvents(cfg.topicId),
    readAllowanceUnits(ledger.cfg),
    getTokenBalance(cfg.customer),
  ]);
  const s = deriveState(events, { now, agent: ledger.cfg.agent });
  return {
    wallet: {
      memberBalance: fromUnits(balance.toString()),
      budgetLeft: fromUnits(allowanceUnits),
      spentToday: s.spentToday,
      pendingApproval: s.pendingApproval,
    },
    delegation: delegationInfo(events, { agent: ledger.cfg.agent }),
  };
}

// One member or agent action at a time: each one reads state that the previous one changes.
let agentBusy = false;
function agentRoute(handler) {
  return async (req, res) => {
    if (!ledger) return res.status(503).json({ ok: false, error: "No agent account in .env. Run npm run agent:create first." });
    if (agentBusy) return res.status(409).json({ ok: false, error: "Another agent action is still running. Try again in a moment." });
    agentBusy = true;
    try {
      res.json({ ok: true, ...(await handler(req)) });
    } catch (err) {
      console.error(`${req.path}:`, err.message);
      res.status(err.httpStatus || 500).json({ ok: false, error: err.message });
    } finally {
      agentBusy = false;
    }
  };
}

function badRequest(message, httpStatus = 400) {
  return Object.assign(new Error(message), { httpStatus });
}

app.get("/api/agent/state", async (req, res) => {
  if (!ledger) return res.json({ enabled: false });
  try {
    res.json({
      enabled: true,
      agent: ledger.cfg.agent,
      busy: agentBusy,
      policy: { version: POLICY.version, budget: POLICY.budget, perRequest: POLICY.perRequest, daily: POLICY.daily },
      models: MODELS(),
      catalog: loadCatalog().map((r) => ({ id: r.id, name: r.name, price: r.price })),
      ...(await agentState()),
    });
  } catch (err) {
    console.error("/api/agent/state:", err.message);
    res.status(500).json({ enabled: true, error: err.message });
  }
});

// Grant, pause, resume or revoke. The amounts are decided here, not taken from the request:
// a grant sets the policy budget, a resume restores what was left when the member paused.
app.post(
  "/api/agent/delegation",
  agentRoute(async (req) => {
    const action = String(req.body.action || "");
    if (!["grant", "pause", "resume", "revoke"].includes(action)) throw badRequest("action must be grant, pause, resume or revoke");
    const { delegation } = await agentState();
    if (action === "pause" && delegation.status !== "active") throw badRequest("The delegation is not active.", 409);
    if (action === "resume" && !(delegation.status === "paused" && delegation.resumeBudget > 0)) throw badRequest("Nothing to resume. Grant a new budget instead.", 409);
    const budget = action === "grant" ? POLICY.budget : action === "resume" ? delegation.resumeBudget : 0;

    const d = await setDelegation(ledger, { action, budget, memberKey: customerKey });
    const visible = await waitForAllowance(ledger.cfg, d.budget);
    return { ...d, visible, hashscan: hashscan.tx(d.txId) };
  })
);

app.post(
  "/api/agent/run",
  agentRoute(async (req) => {
    const instruction = String(req.body.instruction || "").trim();
    const modelName = String(req.body.model || "claude");
    if (!instruction) throw badRequest("Write a request for the agent.");
    if (instruction.length > 500) throw badRequest("Keep the request under 500 characters.");
    if (!MODELS().some((m) => m.id === modelName)) throw badRequest("model must be claude or qwen");

    const { model, finalText, ms, result } = await runAgent({ ledger, modelName, instruction });
    return {
      runId: result.runId,
      outcome: result.outcome,
      actions: result.actions,
      toolCalls: result.toolCalls,
      traceSha256: result.traceSha256,
      model,
      finalText,
      ms,
    };
  })
);

// The member signs or declines. Only the request that is pending on the audit topic can be answered:
// the member's key never signs a schedule id that merely arrived in a request body.
app.post(
  "/api/agent/approval",
  agentRoute(async (req) => {
    const scheduleId = String(req.body.scheduleId || "");
    const decision = String(req.body.decision || "");
    if (!["sign", "decline"].includes(decision)) throw badRequest("decision must be sign or decline");
    const { wallet } = await agentState();
    if (!wallet.pendingApproval || wallet.pendingApproval.schedule_id !== scheduleId) {
      throw badRequest("No pending approval with that id. It may have expired or been answered already.", 409);
    }

    if (decision === "decline") return declineApproval(ledger, { scheduleId });
    const r = await signApproval(ledger, { scheduleId, memberKey: customerKey });
    return { ...r, hashscan: r.transferTx ? hashscan.tx(r.transferTx.split("?")[0]) : null };
  })
);

// Local only: these endpoints sign with keys from .env and can call a paid model API.
app.listen(PORT, "127.0.0.1", () => {
  console.log(`✨ Loyalty server: http://localhost:${PORT}`);
  console.log(`   token:  ${cfg.tokenId}`);
  console.log(`   topic:  ${cfg.topicId}`);
});
