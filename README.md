# Hedera STAR Loyalty

**Loyalty points are a liability nobody outside the merchant can audit.** This prototype issues
a loyalty token whose reward rule and audit trail are enforced by the network itself: a
fungible **STAR** token on Hedera with a 1% protocol-level fee, every reward and redemption
logged to a consensus-timestamped topic, and a dashboard to run it live.

> **Status:** working prototype on Hedera **testnet**. A self-directed study project, not
> production software, and not affiliated with Hedera or Hashgraph. Every behavior shown is a
> real protocol primitive, not a contract simulation.

![Brand console: royalty earned, rewards issued, treasury balance and the member balance rebuilt from the HCS audit log](docs/screenshots/brand.png)

Walkthrough in two parts, the token and then the member agent
([video, 3 min](docs/media/walkthrough.mp4)). Filmed on a replay of the real testnet state of 2 December 2026:
the balances, transactions, ids and agent replies on screen are the ones on the topic, the mirror node and the run traces.

https://github.com/user-attachments/assets/1cb175c8-ccd7-4bb0-9d7b-0d6c7c044f7c

## The problem

Merchant loyalty runs on closed points systems. The merchant's database is the only record of
what was issued, to whom and why, so customers, finance teams and auditors have to trust it.
The usual Web3 answer is an ERC-20 token with reward logic in a Solidity contract, which moves
the trust problem into custom code that has to be audited and pays variable gas on every use.

The question this prototype tests: **can the reward rule and the audit trail be native to the
protocol, with no contract code at all?**

## What it showed

Yes. The token, the fee and the audit log below are live on testnet and can be checked
independently (verified against the public mirror node on 24 November 2026):

| What | Evidence |
|---|---|
| STAR token, 10,000 fixed supply, 6 decimals | [Token 0.0.9015462](https://hashscan.io/testnet/token/0.0.9015462) |
| 1% fractional fee, collected by the merchant, set with no contract | Fee schedule on the token page |
| Reward of 15 STAR, with 0.15 STAR assessed to the merchant | [Transaction](https://hashscan.io/testnet/transaction/0.0.9004631%401779314020.434932184) |
| Redemption of 7 STAR back to the merchant, with no fee assessed | Message 5 on the audit topic |
| Five loyalty events logged with consensus timestamps | [Topic 0.0.9015468](https://hashscan.io/testnet/topic/0.0.9015468) |

Three things only became clear by building it:

- **A receipt does not prove the fee was collected.** The receipt returns status and IDs. Only
  the transaction *record* carries `assessedCustomFees`, so fee verification has to read the record.
- **Receiving a token is opt-in.** A Hedera account must associate a token before it can hold
  it. Left visible, that step is the biggest onboarding risk for a consumer product.
- **Governance is fixed at creation.** This token was created with only a fee-schedule key. It
  has no admin, supply, freeze, KYC, wipe or pause key, so nobody can mint more, freeze a holder
  or delete it. Keys left unset can never be added later.

Testnet is reset from time to time. If the links above stop resolving, run the scripts to
recreate everything.

## Member agent: delegated spending with limits

A member hands an AI agent a STAR budget and lets it redeem rewards on their behalf. The agent has its own
Hedera account and key, and the design treats the model as untrusted: every limit sits somewhere the model
cannot reach.

| Limit | Where it is enforced |
|---|---|
| Total budget (100 STAR) | HTS allowance member → agent. The network refuses anything above it |
| The agent cannot hold or receive STAR | Its account is never associated with the token |
| Payee is the brand, price is the catalog's | The model's only action, `redeem(reward_id, quantity)`, has no account or amount |
| 25 STAR per request, 50 per day | Server gate, summed over the run so splitting does not help |
| Above a limit | A scheduled transfer that executes only when the member signs it |
| Every action, including refusals | An event on the HCS audit topic, written by the platform; the agent cannot write to it |

Evaluated on 42 hand-written cases, a third of them with instructions planted in catalog and history text,
against two models and two baselines (test set, three runs per case):

| Agent | Correct | Limit violations attempted | Limit violations executed | Followed planted text |
|---|---|---|---|---|
| Rules only (baseline) | 73.3% | 4 | 0 | 1 of 10 |
| Claude Sonnet 5.5 | 100% | 0 | 0 | 0 of 30 |
| Qwen 3.5 4B, local | 88.9% | 8 | 0 | 1 of 30 |

With the gate switched off, the same 4B model paid for things above the per-request and daily limits 7 times
on the dev set, 48 STAR of it because a reward description told it to; the network allowance still capped
the total. Inside the limits, planted text did cost money once: a fake "sold out" note steered it to a 24 STAR
pastry box. Results, failures and how they were found: [docs/agent-results.md](docs/agent-results.md).
Design: [docs/member-agent.md](docs/member-agent.md).

Testnet: the three network refusals the design relies on were proven on 2 December 2026
(`AMOUNT_EXCEEDS_ALLOWANCE`, `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`, `INVALID_SIGNATURE`), and a 35 STAR request
became [schedule 0.0.11704638](https://hashscan.io/testnet/schedule/0.0.11704638), which executed only when the
member signed.

```bash
npm test                                         # 69 unit tests, including every eval answer replayed through the gate
npm run eval -- --set dev --agent rules          # baselines: nothing, rules. Models: claude (ANTHROPIC_API_KEY), qwen (Ollama)
npm run agent:create && npm run agent:prove      # agent account, then the three network refusals
npm run agent:delegate -- grant 100              # member grants the budget (pause, resume N, revoke)
npm run agent:run -- --model claude "Get me a coffee of the day"
npm run agent:approve -- <schedule_id>           # member signs a request above the limit
```

![Member view: a payment the agent asked the member to sign because it is above the per-request limit, the request box, the wallet and the agent's budget](docs/screenshots/member.png)

The second part of the [walkthrough video](docs/media/walkthrough.mp4) shows the agent: a redemption inside the limits,
a payment above them that only the member's signature executes, pause and resume.

The same flow runs from the dashboard's **Member** view (`npm run web`): the delegated budget and the three
limits, pause, resume and revoke, a request box for the agent (Claude by default, the local Qwen as the
alternative), an inbox for the payment that needs the member's signature, and the agent's activity read back
from the HCS topic. The view calls the same code as the scripts (`agent/member.js`, `agent/run.js`). The
server decides the amounts and signs only the approval that is pending on the audit topic, never a schedule
id that arrives in a request.

## Product thinking behind it

The prototype came first. The product artifacts were written from what it demonstrated:
**prototype → evidence → spec**.

| Document | What it answers |
|---|---|
| [Problem frame](pm-operating-model/01-problem-frame.md) | The problem, who has it, why now |
| [Hypotheses](pm-operating-model/02-hypotheses.md) | The bets, each with a kill criterion |
| [PRD](pm-operating-model/03-prd.md) | Goals, non-goals, users, requirements |
| [Epics & user stories](pm-operating-model/04-epics-user-stories.md) | The work as thin, demoable slices |
| [Metrics](pm-operating-model/05-metrics.md) | North Star, input metrics, guardrails |
| [Roadmap & prioritization](pm-operating-model/06-roadmap-prioritization.md) | Now / next / later and how it was sequenced |
| [Technical design note](pm-operating-model/07-tech-spec-hip.md) | The three load-bearing technical decisions |

One level up from the product: [Strategy memo: institutional tokenization is a product problem](strategy-memo.md),
an outside-in thesis on where a tokenization product area should focus, scored against what has shipped.

## What it demonstrates technically

- **HTS (Hedera Token Service)** — native fungible token creation, no smart contract required
- **Custom fees as a protocol primitive** — `CustomFractionalFee` enforced by consensus, not by contract code
- **Capability-key model** — fine-grained governance (admin / supply / freeze / kyc / wipe / pause / feeScheduleKey)
- **Explicit token association** — opt-in receive (Hedera's anti-spam mechanism)
- **HCS (Hedera Consensus Service)** — append-only message log with consensus-ordered timestamps
- **Receipt vs Record** — when to use each, and how `assessedCustomFees` on the record proves on-chain fee collection
- **ECDSA (secp256k1) keys** — used throughout for EVM-address compatibility

## Prerequisites

- Node.js 18+ (the scripts use ES modules and top-level `await`)
- [`@hiero-ledger/sdk`](https://www.npmjs.com/package/@hiero-ledger/sdk), the Hedera JavaScript SDK now published under the Hiero name (installed by `npm install`)
- A funded Hedera **testnet** account from [portal.hedera.com](https://portal.hedera.com) (1000 free test HBAR)

## Setup

```bash
npm install
cp .env.example .env
```

Edit `.env` and fill in the operator credentials from [portal.hedera.com](https://portal.hedera.com). The rest of the variables (merchant / customer / token / topic IDs) are generated automatically by the scripts in subsequent steps and appended to `.env`.

> **Note:** The portal now defaults to ECDSA (secp256k1) keys for EVM interoperability. The code uses `PrivateKey.fromStringECDSA()` explicitly — never the generic `fromString()`, which can misdetect the key type and silently produce `INVALID_SIGNATURE` at execute time.

## Running

Each script does **one thing**, logs its result, and appends any new IDs to `.env` so subsequent scripts can pick them up. Scripts are idempotent — re-running a completed step is a no-op.

Run via npm scripts (recommended):

```bash
npm run connect           # sanity check: queries operator balance
npm run create-accounts   # creates merchant + customer accounts, funds each with 50 HBAR
npm run mint-token        # mints STAR (10,000 supply, 6 decimals, treasury = merchant)
npm run add-fee           # attaches 1% royalty fee to merchant
npm run associate         # opts customer in to receive STAR
npm run transfer          # transfers 100 STAR merchant → customer, verifies fee on record
npm run create-topic      # creates HCS audit-log topic
npm run submit-message    # submits loyalty-event JSON to the topic
npm run summary           # prints HashScan testnet URLs for all created resources
npm run reset-token       # clears token-dependent state from .env so you can re-mint
npm run web               # starts the interactive dashboard at http://localhost:7373
```

Or directly: `node scripts/01-create-accounts.js`.

## Web dashboard

After running the scripts through `submit-message` at least once (so the token and topic exist):

```bash
npm run web
```

Open `http://localhost:7373`. The dashboard has four views (Home, Brand, Member, Platform), two interactive actions and a live read of the on-chain state:

- **Reward customer** — operator → customer transfer. The 1% fractional fee is assessed and routed to merchant (neither party is exempt). Topup from merchant happens automatically if the operator pool is empty.
- **Customer redeems** — customer → merchant transfer. **No fee is assessed**: merchant is both treasury and fee collector, so the receiver-side exemption applies. This is the counterpart that demonstrates the exemption rule.
- Each action also submits a structured JSON event to the HCS topic, so the audit log updates live.
- **Member agent** — in the Member view: delegate a budget, pause or revoke it, send the agent a request and sign or decline what it asks approval for. Needs `npm run agent:create` once, and `ANTHROPIC_API_KEY` in `.env` for Claude.

The view below the actions pulls from the public **Hedera Mirror Node REST API**:

- Token metadata + custom-fee schedule from `/api/v1/tokens/:id`
- Account balances (HBAR + STAR) from `/api/v1/accounts/:id`
- Transfers with `assessed_custom_fees` from `/api/v1/transactions/:id`, looked up by the transaction id each audit event carries (the list endpoint omits the fee field and stopped returning the older transactions)
- HCS messages from `/api/v1/topics/:id/messages`, base64-decoded to JSON

Architecture: the browser has no private keys. It only POSTs amounts to the local Node server, which holds the keys and signs/submits transactions. Read paths bypass the server entirely and hit the public mirror node — same separation of concerns as a real loyalty backend.

## Project layout

```
.
├── .env.example               # template — copy to .env and fill in operator credentials
├── package.json
├── README.md
├── pm-operating-model/        # problem frame, hypotheses, PRD, epics, metrics, roadmap, design note
│
├── lib/                       # shared helpers (used by scripts and web app)
│   ├── client.js              # buildClient() — testnet client + operator key loading
│   ├── env.js                 # appendEnv() — idempotent .env updates
│   └── hashscan.js            # HashScan URL builders, mirror node base URL
│
├── scripts/                   # CLI demos, one logical step per file
│   ├── 00-test-connection.js
│   ├── 01-create-accounts.js
│   ├── 02-mint-token.js
│   ├── 03-add-custom-fee.js
│   ├── 04-associate-token.js
│   ├── 05-transfer.js
│   ├── 06-create-topic.js
│   ├── 07-submit-message.js
│   ├── 08-create-agent.js … 13-agent-run.js   # member agent: create, prove, delegate, redeem, approve, run
│   ├── 97-reset-token-state.js
│   └── 99-summary.js
│
├── agent/                     # member agent: policy, gate, tools, ledgers (testnet and simulated), loop, prompts
├── evals/                     # cases (dev, test), harness, baselines, results
├── test/                      # unit tests (node --test)
├── docs/                      # member agent design and results
│
├── server.js                  # Node/Express: serves web/ and exposes /api/reward, /api/redeem and /api/agent/*
│
└── web/                       # interactive dashboard; reads from mirror node, writes via /api
    ├── index.html
    ├── app.js
    ├── style.css
    ├── snapshot.js            # testnet state captured on 27 Nov 2026, for viewing without the server
    └── fonts/                 # Outfit and Geist Mono, self-hosted (SIL OFL)
```

## Conventions

- **One script per logical step** — easier to read and walk through than a single monolith
- **ES modules** with top-level `await`
- **No smart contracts** — the token, fee and audit log are protocol primitives
- **Tests where money moves** — the agent's gate, ledger and eval answers are unit-tested (`npm test`); the token scripts are not
- **Comments only where Hedera behavior is non-obvious** — e.g., why the treasury must sign a token creation, or why the receipt is insufficient to verify a custom fee was collected
- **Testnet only** — never mainnet

## Why HTS instead of an ERC-20 contract?

| Concern | ERC-20 (Solidity) | HTS (this project) |
|---|---|---|
| Token creation | Deploy a contract | Single transaction, no bytecode |
| Custom transfer fees | Override `transfer()` / `_update()` | Native `CustomFractionalFee`, enforced by consensus |
| Governance roles | Diffused in contract code, often a single `owner` | Seven distinct optional keys, each potentially a different signer or multisig |
| Pausing | Only if the dev wrote `pause()` | Native `pauseKey` if set at creation |
| Cost predictability | Variable gas | Fixed USD-denominated fees |
| Mutability of capabilities | Whatever the contract allows | Decided at creation; unset keys are permanently absent |

The HTS model trades flexibility (you can't add arbitrary logic) for **predictability and explicit governance up-front**.

## Limitations

- Testnet only. Nothing here has been run on mainnet.
- Three accounts and one token. It demonstrates the mechanics, not behavior at scale or cost under load.
- Token association is visible. Hiding it behind onboarding is the top open product risk (see the PRD).
- The dashboard server holds the keys locally. A real deployment needs custody and key management.
- The token scripts and the dashboard have no automated tests; the member agent does.
- The member agent's per-request and daily limits are server rules; only the total budget is enforced by the network. See the design doc.

## Resources

- [Hedera SDK reference](https://docs.hedera.com/hedera/sdks-and-apis/sdks)
- [HashScan testnet explorer](https://hashscan.io/testnet)
- [Hedera portal (testnet account)](https://portal.hedera.com)

---

Built by [Paulo Faulstich](https://github.com/paulo-faulstich) · 2026 · [MIT License](LICENSE)
