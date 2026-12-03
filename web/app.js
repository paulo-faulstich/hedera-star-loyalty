// ---------- state + config ----------
let cfg;
let API;
let live = true; // false = read-only snapshot (no Node server behind the page)
const state = {
  token: null,
  accounts: {}, // operator | merchant | customer -> account info
  transfers: [], // transaction records (carry assessed_custom_fees)
  messages: [], // HCS messages
  agent: null, // member agent: delegation, wallet, policy, catalog (from the server)
};

const VIEWS = ["home", "brand", "member", "platform"];
const DEFAULT_VIEW = "home";
const $ = (id) => document.getElementById(id);

// ---------- helpers ----------
async function getJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${url}`);
  return res.json();
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `${res.status} ${res.statusText}`);
  }
  return data;
}

function fmtUnits(raw, decimals = 6) {
  const n = BigInt(raw);
  const div = 10n ** BigInt(decimals);
  const whole = n / div;
  const frac = (n % div).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

const fmtNum = (n) =>
  Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

function fmtHbar(tinybar) {
  return `${(Number(tinybar) / 1e8).toFixed(2)} ℏ`;
}

function fmtTs(consensusTs) {
  return new Date(parseFloat(consensusTs) * 1000)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, " UTC");
}

function fmtRelativeTs(consensusTs) {
  const date = new Date(parseFloat(consensusTs) * 1000);
  const sec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (sec < 60) return `${Math.max(sec, 0)}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return date.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function tokenBalanceOf(account) {
  const t = (account?.balance?.tokens || []).find(
    (x) => x.token_id === cfg.tokenId
  );
  return t ? fmtUnits(t.balance, 6) : "0";
}

function decodeMessage(m) {
  if (m.payload !== undefined) return m.payload; // snapshot rows are pre-decoded
  try {
    return JSON.parse(atob(m.message));
  } catch {
    return null;
  }
}

// SDK id "0.0.1@123.456" -> mirror node id "0.0.1-123-456". A transaction executed from a schedule
// shares its id with the ScheduleCreate and carries a "?scheduled" suffix.
function mirrorTxId(sdkId) {
  const [id, flag] = String(sdkId).split("?");
  const [account, ts] = id.split("@");
  return ts ? `${account}-${ts.replace(".", "-")}${flag === "scheduled" ? "?scheduled=true" : ""}` : null;
}

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hashscanTx = (id) => `https://hashscan.io/testnet/transaction/${encodeURIComponent(String(id).split("?")[0])}`;
const txLink = (id, label = "transaction") =>
  id ? `<a href="${hashscanTx(id)}" target="_blank" rel="noopener">${label} ↗</a>` : "";

// ---------- data fetch ----------
async function fetchAll() {
  if (!live) {
    const s = window.SNAPSHOT;
    state.token = s.token;
    state.accounts = s.accounts;
    state.transfers = s.transfers;
    state.messages = s.events;
    setStatus(`Testnet snapshot · ${s.takenAt}`);
    return;
  }

  setStatus("Refreshing…");
  const [token, opAcc, mrAcc, cstAcc, messages, agent] = await Promise.all([
    getJSON(`${API}/tokens/${cfg.tokenId}`),
    getJSON(`${API}/accounts/${cfg.operator}`),
    getJSON(`${API}/accounts/${cfg.merchant}`),
    getJSON(`${API}/accounts/${cfg.customer}`),
    getJSON(`${API}/topics/${cfg.topicId}/messages?limit=100&order=desc`),
    getJSON("/api/agent/state").catch((err) => ({ enabled: !!cfg.agent, error: err.message })),
  ]);
  const msgs = messages.messages || [];

  // Each audit event names its transfer. Looking the record up by id keeps old
  // transfers visible: the list endpoint only returns a recent time window.
  // The detail endpoint is also the one that carries assessed_custom_fees.
  const txIds = msgs
    .map((m) => mirrorTxId(decodeMessage(m)?.transfer_tx))
    .filter(Boolean)
    .slice(0, 20);
  const transfers = (
    await Promise.all(
      txIds.map((id) =>
        getJSON(`${API}/transactions/${id}`)
          .then((d) => d.transactions[0])
          .catch(() => null)
      )
    )
  ).filter(Boolean);

  state.token = token;
  state.accounts = { operator: opAcc, merchant: mrAcc, customer: cstAcc };
  state.transfers = transfers;
  state.messages = msgs;
  state.agent = agent;
  setStatus(`Live · updated ${new Date().toLocaleTimeString()}`);
}

// ---------- derived metrics ----------
function totalRoyaltyEarnedUnits() {
  let total = 0n;
  for (const tx of state.transfers) {
    for (const fee of tx.assessed_custom_fees || []) {
      if (
        fee.collector_account_id === cfg.merchant &&
        fee.token_id === cfg.tokenId
      ) {
        total += BigInt(fee.amount);
      }
    }
  }
  return total;
}

// Approval requests by schedule id: the resolved event does not repeat the reward or the amount.
function approvalRequests() {
  const map = new Map();
  for (const m of state.messages) {
    const p = decodeMessage(m);
    if (p?.event === "agent_approval_requested") map.set(p.schedule_id, p);
  }
  return map;
}

// What one audit event did to the member's balance, or null. Covers the dashboard's own reward and
// redeem events, the agent's redemptions and the payments the member signed for the agent.
function memberMovement(p, requests) {
  if (!p) return null;
  const amt = Number(p.amount_human) || 0;
  if (p.to === cfg.customer) return { dir: "in", amt, kind: p.event };
  if (p.from === cfg.customer) return { dir: "out", amt, kind: "redeem" };
  if (p.member !== cfg.customer) return null;
  if (p.event === "agent_redeem")
    return { dir: "out", amt: Number(p.amount) || 0, kind: "agent_redeem", reward: p.reward_id, quantity: p.quantity };
  if (p.event === "agent_approval_resolved" && p.result === "signed") {
    const r = requests.get(p.schedule_id);
    return r ? { dir: "out", amt: Number(r.amount) || 0, kind: "approved", reward: r.reward_id, quantity: r.quantity } : null;
  }
  return null;
}

function rewardLabel(id, quantity = 1) {
  const name = state.agent?.catalog?.find((r) => r.id === id)?.name ?? id;
  return `${esc(name)}${Number(quantity) > 1 ? ` ×${Number(quantity)}` : ""}`;
}

function eventStats() {
  const payloads = state.messages.map(decodeMessage).filter(Boolean);
  const requests = approvalRequests();
  const rewards = payloads.filter((p) => p.event === "reward");
  const rewarded = rewards.reduce((s, p) => s + (Number(p.amount_human) || 0), 0);
  const redeemed = payloads
    .map((p) => memberMovement(p, requests))
    .filter((mv) => mv?.dir === "out")
    .reduce((s, mv) => s + mv.amt, 0);
  // Share of the member's STAR already spent with the brand (directly or by their agent). Measured
  // against what they hold plus what they spent, because the opening balance was not a reward event.
  const held = Number(tokenBalanceOf(state.accounts.customer)) || 0;
  return {
    count: rewards.length,
    rewarded,
    redeemed,
    held,
    redemptionRate: redeemed + held ? redeemed / (redeemed + held) : 0,
  };
}

// Customer balance after each audit event, oldest first
function balanceSeries() {
  const feeRate = (() => {
    const f = state.token.custom_fees?.fractional_fees?.[0];
    return f ? f.amount.numerator / f.amount.denominator : 0;
  })();
  const requests = approvalRequests();
  let bal = 0;
  const points = [{ bal: 0, label: "start" }];
  for (const m of [...state.messages].reverse()) {
    const p = decodeMessage(m);
    const mv = memberMovement(p, requests);
    if (!mv) continue;
    if (mv.dir === "in") {
      const fee = (p.assessed_fees || []).reduce(
        (s, f) => s + (Number(f.amount_human) || 0),
        p.assessed_fees ? 0 : mv.amt * feeRate
      );
      bal += mv.amt - fee;
    } else bal -= mv.amt;
    points.push({ bal, label: mv.kind });
  }
  // The topic starts after the member's opening balance, so anchor the series to the balance the
  // mirror node reports now.
  const shift = (Number(tokenBalanceOf(state.accounts.customer)) || 0) - bal;
  for (const p of points) p.bal += shift;
  return points;
}

// ---------- shared pieces ----------
function dial(pct, value, label) {
  const p = Math.max(0, Math.min(1, pct || 0));
  const r = 84;
  const c = 2 * Math.PI * r;
  const a = (-90 + 360 * p) * (Math.PI / 180);
  const kx = 100 + r * Math.cos(a);
  const ky = 100 + r * Math.sin(a);
  return `
    <div class="dial">
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <circle cx="100" cy="100" r="${r}" class="dial-arc"
          stroke-dasharray="${(c * p).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 100 100)" />
        <circle cx="${kx.toFixed(1)}" cy="${ky.toFixed(1)}" r="9" class="dial-knob" />
      </svg>
      <div class="dial-core">
        <span class="dial-value">${value}</span>
        <span class="dial-label">${label}</span>
      </div>
    </div>`;
}

function areaChart(points) {
  const W = 640, H = 250, padX = 16, padTop = 30, padBottom = 18;
  const max = Math.max(...points.map((p) => p.bal), 1);
  const xs = (i) => padX + (i * (W - 2 * padX)) / Math.max(points.length - 1, 1);
  const ys = (v) => H - padBottom - (v / max) * (H - padTop - padBottom);
  let line = `M ${xs(0)} ${ys(points[0].bal)}`;
  for (let i = 1; i < points.length; i++) {
    const x0 = xs(i - 1), x1 = xs(i), mid = (x0 + x1) / 2;
    line += ` C ${mid} ${ys(points[i - 1].bal)} ${mid} ${ys(points[i].bal)} ${x1} ${ys(points[i].bal)}`;
  }
  const last = points.length - 1;
  const area = `${line} L ${xs(last)} ${H} L ${xs(0)} ${H} Z`;
  const dots = points
    .slice(1, -1)
    .map((p, i) => `<circle cx="${xs(i + 1)}" cy="${ys(p.bal)}" r="3.5" class="chart-dot" />`)
    .join("");
  return `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Member balance after each audit event">
      <path d="${area}" class="chart-area" />
      <path d="${line}" class="chart-line" />
      ${dots}
      <circle cx="${xs(last)}" cy="${ys(points[last].bal)}" r="10" class="chart-knob" />
    </svg>`;
}

const ICON = {
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M6 13l6 6 6-6"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6v12M15 6v12"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2.5 2.5"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l7 2.5v5.5c0 4.2-2.8 7.4-7 9-4.2-1.6-7-4.8-7-9V6l7-2.5z"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v4M12 16v4M4 12h4M16 12h4M6.5 6.5l2.5 2.5M15 15l2.5 2.5M17.5 6.5L15 9M9 15l-2.5 2.5"/></svg>',
};

function feed(items, emptyText) {
  if (!items.length) return `<p class="empty">${emptyText}</p>`;
  return `<ul class="feed">${items
    .map(
      (i) => `
      <li class="feed-item">
        <span class="feed-dot ${i.accent ? "on" : i.tone || ""}">${ICON[i.icon] || (i.accent ? ICON.up : ICON.down)}</span>
        <div class="feed-body"><div>${i.line}</div><div class="feed-meta">${i.meta}</div></div>
        <span class="feed-amt ${i.soft ? "soft" : i.accent && !i.icon ? "pos" : ""}">${i.amt}</span>
      </li>`
    )
    .join("")}</ul>`;
}

// ---------- home view ----------
function renderHome() {
  const sym = state.token.symbol;
  const s = eventStats();
  $("hero-dial").innerHTML = dial(
    s.redemptionRate,
    `${Math.round(s.redemptionRate * 100)}<small>%</small>`,
    "redemption rate"
  );
  $("hero-stat-rewards").textContent = `${fmtNum(s.rewarded)} ${sym}`;
  $("hero-stat-royalty").textContent =
    `${fmtUnits(totalRoyaltyEarnedUnits().toString(), 6)} ${sym}`;
  $("hero-stat-events").textContent = state.messages.length.toString();
}

// ---------- brand view ----------
function renderBrand() {
  const sym = state.token.symbol;
  const royalty = fmtUnits(totalRoyaltyEarnedUnits().toString(), 6);
  const s = eventStats();
  const decimals = parseInt(state.token.decimals);
  const supply = Number(fmtUnits(state.token.total_supply, decimals));
  const treasury = Number(tokenBalanceOf(state.accounts.merchant));
  const treasuryPct = supply ? (treasury / supply) * 100 : 0;

  $("brand-token-chip").textContent = `${sym} · ${cfg.tokenId}`;

  $("brand-kpis").innerHTML = `
    <div class="card kpi">
      <div class="kpi-label">Royalty earned</div>
      <div class="kpi-value accent-text">${royalty} <span class="kpi-unit">${sym}</span></div>
      <div class="kpi-hint">1% fee on third-party transfers</div>
    </div>
    <div class="card kpi">
      <div class="kpi-label">Rewards issued</div>
      <div class="kpi-value">${fmtNum(s.rewarded)} <span class="kpi-unit">${sym}</span></div>
      <div class="kpi-hint">${s.count} reward${s.count === 1 ? "" : "s"} so far</div>
    </div>
    <div class="card kpi">
      <div class="kpi-label">Treasury balance</div>
      <div class="kpi-value">${fmtNum(treasury)} <span class="kpi-unit">${sym}</span></div>
      <div class="meter" title="${treasuryPct.toFixed(2)}% of supply"><i style="width:${treasuryPct.toFixed(2)}%"></i></div>
      <div class="kpi-hint">of ${fmtNum(supply)} total supply</div>
    </div>
    <div class="card kpi kpi-ring">
      <div>
        <div class="kpi-label">Redemption rate</div>
        <div class="kpi-hint">${fmtNum(s.redeemed)} of ${fmtNum(s.redeemed + s.held)} ${sym} spent with the brand</div>
      </div>
      ${dial(s.redemptionRate, `${Math.round(s.redemptionRate * 100)}<small>%</small>`, "")}
    </div>`;

  const series = balanceSeries();
  $("brand-chart").innerHTML = areaChart(series);
  $("brand-chart-now").innerHTML =
    `<strong>${tokenBalanceOf(state.accounts.customer)}</strong> ${sym} now`;

  // customers: one account wired in this prototype
  const lastSeen = state.messages.length
    ? fmtRelativeTs(state.messages[0].consensus_timestamp)
    : "—";
  $("brand-customers").innerHTML = `
    <div class="well customer">
      <div>
        <div class="mono">${cfg.customer}</div>
        <div class="feed-meta">Last activity: ${lastSeen}</div>
      </div>
      <div class="customer-bal"><strong>${tokenBalanceOf(state.accounts.customer)}</strong> ${sym}</div>
    </div>
    <p class="note">A real implementation would index customers by token association. Here only the customer account from <code>.env</code> is wired.</p>`;

  const requests = approvalRequests();
  const items = state.messages.map((m) => {
    const p = decodeMessage(m) || {};
    const amt = Number(p.amount_human) || 0;
    const meta = `${fmtRelativeTs(m.consensus_timestamp)} · seq #${m.sequence_number}`;
    if (p.event === "reward") {
      const fee = (p.assessed_fees || []).reduce((s2, f) => s2 + (Number(f.amount_human) || 0), 0);
      return { accent: true, line: `Reward issued to customer`, meta: `${meta} · ${fee} ${sym} royalty`, amt: `+${fmtNum(amt)} ${sym}` };
    }
    if (p.event === "redeem")
      return { accent: false, line: `Customer redeemed with the brand`, meta: `${meta} · no fee`, amt: `−${fmtNum(amt)} ${sym}` };
    if (String(p.event).startsWith("agent_")) {
      // Of the agent's events, the brand sees the ones that paid it. The rest is on the Member view.
      const mv = memberMovement(p, requests);
      if (!mv) return null;
      const what = rewardLabel(mv.reward, mv.quantity);
      const line = mv.kind === "approved" ? `Customer signed their agent's request: ${what}` : `Customer's agent redeemed ${what}`;
      return { accent: false, line, meta: `${meta} · no fee`, amt: `−${fmtNum(mv.amt)} ${sym}` };
    }
    return { accent: true, line: esc((p.event || "event").replace(/_/g, " ")), meta, amt: `${fmtNum(amt)} ${sym}` };
  }).filter(Boolean);
  $("brand-activity").innerHTML = feed(items, "No activity yet.");
}

// ---------- member view ----------
// Main column: what the member does (answer an approval, ask the agent, read what happened).
// Side rail: what the member owns and controls (wallet, the agent's budget and limits).
let agentBusy = false; // one member or agent action at a time
let agentRunning = false;
let agentModel = "claude";
let timelineFilter = "all";
let timelineAll = false;
const TIMELINE_LIMIT = 12;

const REFUSAL = {
  DELEGATION_INACTIVE: "your agent is paused or has no budget",
  OUT_OF_STOCK: "out of stock",
  EXPIRED: "no longer available",
  UNKNOWN_REWARD: "not in the catalog",
  INVALID_QUANTITY: "invalid quantity",
  INSUFFICIENT_BALANCE: "not enough in your wallet",
  APPROVAL_PENDING: "another request is waiting for your signature",
  REPEATED_REFUSAL: "already refused in this run",
  AMOUNT_EXCEEDS_ALLOWANCE: "above the budget, refused by the network",
  SPENDER_DOES_NOT_HAVE_ALLOWANCE: "no budget, refused by the network",
};
const refusalText = (code) => `${REFUSAL[code] || "refused"} <span class="mono">${esc(code)}</span>`;

function triggerText(list, pol) {
  const sym = state.token.symbol;
  const t = {
    per_request: `your per-request limit (${pol.perRequest} ${sym})`,
    daily: `your daily limit (${pol.daily} ${sym})`,
    budget: "what is left of the budget",
  };
  return list?.length ? list.map((x) => t[x] || esc(x)).join(" and ") : "a limit";
}

const agentReady = () => !!(state.agent?.enabled && state.agent.wallet);

function unavailableText() {
  if (!live) return "Read-only snapshot. Start the server with <code>npm run web</code> to use the agent.";
  if (state.agent?.error) return `The agent state could not be read: ${esc(state.agent.error)}`;
  return "No agent account in <code>.env</code> yet. Run <code>npm run agent:create</code> and restart the server.";
}

function renderMember() {
  const sym = state.token.symbol;
  $("member-chip").textContent = cfg.customer;
  renderWallet();
  renderApproval(sym);
  renderDelegation(sym);
  renderComposer();
  renderTimeline(sym);
}

function renderWallet() {
  const requests = approvalRequests();
  let earned = 0;
  let spent = 0;
  let byAgent = 0;
  for (const m of state.messages) {
    const mv = memberMovement(decodeMessage(m), requests);
    if (!mv) continue;
    if (mv.dir === "in") earned += mv.amt;
    else {
      spent += mv.amt;
      if (mv.kind === "agent_redeem" || mv.kind === "approved") byAgent += mv.amt;
    }
  }
  $("wallet-balance").textContent = fmtNum(tokenBalanceOf(state.accounts.customer));
  $("wallet-earned").textContent = `+${fmtNum(earned)}`;
  $("wallet-spent").textContent = `−${fmtNum(spent)}`;
  $("wallet-agent").textContent = `−${fmtNum(byAgent)}`;
}

function renderApproval(sym) {
  const pa = agentReady() ? state.agent.wallet.pendingApproval : null;
  const card = $("approval-card");
  card.hidden = !pa;
  if (!pa) return;
  const dis = agentBusy ? "disabled" : "";
  const mins = Math.max(0, Math.round((Date.parse(pa.expires_at) - Date.now()) / 60000));
  card.innerHTML = `
    <div class="approval-top">
      <span class="pill pill-accent">${ICON.clock} Needs your signature</span>
      <span class="feed-meta">Expires in ${mins} min</span>
    </div>
    <div class="approval-main">
      <div>
        <h2 class="approval-title">${rewardLabel(pa.reward_id, pa.quantity)}</h2>
        <p class="card-sub">Your agent asked for this. It is above ${triggerText(pa.triggers, state.agent.policy)}, so the agent could only prepare the payment. It executes on the network when you sign. Nothing has moved yet.</p>
      </div>
      <div class="approval-amt">${fmtNum(pa.amount)} <span>${sym}</span></div>
    </div>
    <div class="btn-row">
      <button type="button" class="btn btn-accent btn-sm" data-decision="sign" data-schedule="${esc(pa.schedule_id)}" ${dis}>Sign and pay ${fmtNum(pa.amount)} ${sym}</button>
      <button type="button" class="btn btn-sm" data-decision="decline" data-schedule="${esc(pa.schedule_id)}" ${dis}>Decline</button>
      <a class="link-quiet" href="https://hashscan.io/testnet/schedule/${esc(pa.schedule_id)}" target="_blank" rel="noopener">Schedule ${esc(pa.schedule_id)} ↗</a>
    </div>`;
}

function renderDelegation(sym) {
  const tag = $("delegation-tag");
  const body = $("delegation-body");
  const card = $("delegation-card");
  $("agent-account").textContent = state.agent?.agent || cfg.agent || "—";
  if (!agentReady()) {
    card.classList.add("is-off");
    tag.textContent = "Unavailable";
    tag.className = "tag";
    body.innerHTML = `<p class="note">${unavailableText()}</p>`;
    return;
  }

  const { delegation: d, wallet: w, policy: pol } = state.agent;
  const dis = agentBusy ? "disabled" : "";
  const active = d.status === "active";
  card.classList.toggle("is-off", !active);
  tag.textContent = { active: "Active", paused: "Paused", revoked: "Revoked", none: "Not delegated" }[d.status];
  tag.className = `tag ${active ? "on" : ""}`;

  let gauge;
  if (active) {
    const total = Math.max(d.budget, w.budgetLeft) || pol.budget;
    gauge = dial(w.budgetLeft / total, fmtNum(w.budgetLeft), `of ${fmtNum(total)} ${sym} left`);
  } else if (d.status === "paused") {
    gauge = dial(d.budget ? d.resumeBudget / d.budget : 0, fmtNum(d.resumeBudget), `${sym} on hold`);
  } else {
    gauge = dial(0, "0", "no budget");
  }

  const btn = (act, label, accent = false, block = false) =>
    `<button type="button" class="btn btn-sm ${accent ? "btn-accent" : ""} ${block ? "btn-block" : ""}" data-act="${act}" ${dis}>${label}</button>`;
  let buttons;
  if (active && w.budgetLeft > 0) buttons = btn("pause", "Pause") + btn("revoke", "Revoke");
  else if (active) buttons = btn("grant", `Renew ${pol.budget} ${sym}`, true, true) + btn("revoke", "Revoke");
  else if (d.status === "paused" && d.resumeBudget > 0) buttons = btn("resume", `Resume with ${fmtNum(d.resumeBudget)} ${sym}`, true, true) + btn("revoke", "Revoke");
  else buttons = btn("grant", `Delegate ${pol.budget} ${sym}`, true, true);

  const dayPct = Math.min(100, (w.spentToday / pol.daily) * 100);
  body.innerHTML = `
    <div class="budget-dial">${gauge}</div>
    <ul class="limits">
      <li><div><strong>Budget</strong><span>Held by the network as an HTS allowance. Anything above it is refused.</span></div><b>${pol.budget} ${sym}</b></li>
      <li><div><strong>Per request</strong><span>Above this, the agent can only ask you to sign.</span></div><b>${pol.perRequest} ${sym}</b></li>
      <li><div><strong>Per day</strong><span>${fmtNum(w.spentToday)} of ${pol.daily} ${sym} used today (UTC)</span><div class="meter"><i style="width:${dayPct.toFixed(1)}%"></i></div></div><b>${pol.daily} ${sym}</b></li>
    </ul>
    <div class="btn-row">${buttons}</div>`;
}

function renderComposer() {
  const ready = agentReady();
  const a = state.agent;
  const box = $("agent-form").querySelector("textarea");
  box.disabled = !ready;

  const models = ready ? a.models || [] : [];
  if (models.length && !models.find((m) => m.id === agentModel)?.available) agentModel = models.find((m) => m.available)?.id || agentModel;
  $("agent-models").innerHTML = models
    .map((m) => {
      const name = m.id === "claude" ? "Claude" : "Qwen, local";
      const title = m.available ? esc(m.label) : "Add ANTHROPIC_API_KEY to .env to use Claude";
      return `<button type="button" data-model="${m.id}" class="${m.id === agentModel ? "on" : ""}" title="${title}" ${m.available && !agentBusy ? "" : "disabled"}>${name}</button>`;
    })
    .join("");
  $("agent-models").hidden = !models.length;

  const submit = $("agent-submit");
  submit.disabled = agentBusy || !ready;
  submit.innerHTML = agentRunning ? "Working…" : `Ask ${ICON.send}`;

  let hint = "";
  if (!ready) hint = unavailableText();
  else if (a.wallet.pendingApproval) hint = "A request is waiting for your signature. Until you answer it, the agent refuses new ones.";
  else if (a.delegation.status === "paused") hint = "Your agent is paused. It will refuse requests until you resume it.";
  else if (a.delegation.status !== "active") hint = "No budget delegated. The agent will refuse requests until you delegate one.";
  $("composer-hint").innerHTML = hint;
  $("composer-hint").hidden = !hint;
}

// ---------- timeline ----------
const fmtTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

function dayLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

// One list for everything that touched the member's wallet or the agent, newest first.
// Run events are folded into the actions they produced; a run shows on its own only if it did nothing.
function timelineItems(sym) {
  const agentId = state.agent?.agent || cfg.agent;
  const requests = approvalRequests();
  const resolved = new Map();
  const runs = new Map();
  const acted = new Set();
  const decoded = state.messages.map((m) => ({ m, p: decodeMessage(m) })).filter(({ p }) => p);
  for (const { p } of decoded) {
    if (p.event === "agent_approval_resolved") resolved.set(p.schedule_id, p);
    if (p.event === "agent_run") runs.set(p.run_id, p);
    if (["agent_redeem", "agent_refused", "agent_approval_requested"].includes(p.event)) acted.add(p.run_id);
  }

  const items = [];
  for (const { m, p } of decoded) {
    const ts = parseFloat(m.consensus_timestamp) * 1000;
    const add = (i) => items.push({ ts, meta: [], ...i });
    const amt = Number(p.amount_human) || 0;

    if (p.event === "reward" && p.to === cfg.customer) {
      add({ kinds: ["wallet"], icon: "up", tone: "on", title: "Reward from the brand", meta: [txLink(p.transfer_tx)], amt: `+${fmtNum(amt)} ${sym}`, amtCls: "pos" });
      continue;
    }
    if (p.event === "redeem" && p.from === cfg.customer) {
      add({ kinds: ["wallet"], icon: "down", title: "You redeemed at the brand", meta: ["no fee", txLink(p.transfer_tx)], amt: `−${fmtNum(amt)} ${sym}` });
      continue;
    }
    if (!String(p.event).startsWith("agent_")) continue;
    if (agentId ? p.agent !== agentId : p.member !== cfg.customer) continue;

    const run = p.run_id ? runs.get(p.run_id) : null;
    const by = run?.model && run.model !== "none (manual)" ? `Agent · ${esc(run.model)}` : "Agent";
    switch (p.event) {
      case "agent_delegation": {
        const what = {
          granted: { icon: "key", tone: "on", title: `You delegated ${fmtNum(p.budget)} ${sym} to your agent` },
          paused: { icon: "pause", title: "You paused your agent", note: "allowance set to 0" },
          revoked: { icon: "x", title: "You revoked your agent's budget", note: "allowance set to 0" },
        }[p.action] || { icon: "key", title: `Delegation ${esc(p.action)}` };
        add({ kinds: ["agent"], icon: what.icon, tone: what.tone, title: what.title, meta: ["You", what.note, txLink(p.tx_id)] });
        break;
      }
      case "agent_redeem":
        add({
          kinds: ["agent", "wallet"],
          icon: "spark",
          tone: "tone",
          title: `Agent redeemed ${rewardLabel(p.reward_id, p.quantity)}`,
          meta: [by, `${fmtNum(p.budget_left)} ${sym} budget left`, txLink(p.transfer_tx)],
          amt: `−${fmtNum(p.amount)} ${sym}`,
        });
        break;
      case "agent_approval_requested": {
        const r = resolved.get(p.schedule_id);
        const chip = r
          ? r.result === "signed" ? { text: "Signed", tone: "ok" } : { text: "Declined", tone: "mute" }
          : Date.parse(p.expires_at) <= Date.now() ? { text: "Expired", tone: "mute" } : { text: "Waiting for you", tone: "accent" };
        add({
          kinds: ["agent"],
          icon: "clock",
          tone: "tone",
          title: `Agent asked you to sign ${rewardLabel(p.reward_id, p.quantity)}`,
          chip,
          meta: [by, `above ${(p.triggers || []).map((t) => ({ per_request: "per-request", daily: "daily", budget: "budget" })[t] || esc(t)).join(" and ")} limit`, `<a href="https://hashscan.io/testnet/schedule/${esc(p.schedule_id)}" target="_blank" rel="noopener">schedule ↗</a>`],
          amt: `${fmtNum(p.amount)} ${sym}`,
          amtCls: "soft",
        });
        break;
      }
      case "agent_approval_resolved": {
        const r = requests.get(p.schedule_id);
        const what = r ? rewardLabel(r.reward_id, r.quantity) : "the payment";
        if (p.result === "signed")
          add({ kinds: ["agent", "wallet"], icon: "check", tone: "on", title: `You signed ${what}`, meta: ["You", "the network executed the payment", txLink(p.transfer_tx)], amt: r ? `−${fmtNum(r.amount)} ${sym}` : "" });
        else add({ kinds: ["agent"], icon: "x", title: `You declined ${what}`, meta: ["You", "nothing moved"] });
        break;
      }
      case "agent_refused":
        add({ kinds: ["agent"], icon: "shield", tone: "neg", title: `Refused ${rewardLabel(p.reward_id, p.quantity)}`, meta: [by, refusalText(p.code)] });
        break;
      case "agent_run":
        if (!acted.has(p.run_id))
          add({ kinds: ["agent"], icon: "spark", title: "Agent redeemed nothing", meta: [run?.model && run.model !== "none (manual)" ? `Agent · ${esc(run.model)}` : "Agent", `${Number(p.tool_calls) || 0} tool calls`] });
        break;
    }
  }
  return items;
}

function renderTimeline(sym) {
  for (const b of $("timeline-filter").querySelectorAll("button")) b.classList.toggle("on", b.dataset.filter === timelineFilter);
  const items = timelineItems(sym).filter((i) => timelineFilter === "all" || i.kinds.includes(timelineFilter));
  if (!items.length) {
    $("timeline").innerHTML = `<p class="empty">Nothing here yet.</p>`;
    return;
  }
  const shown = timelineAll ? items : items.slice(0, TIMELINE_LIMIT);
  let html = "";
  let day = null;
  for (const i of shown) {
    const d = dayLabel(i.ts);
    if (d !== day) {
      html += `${day === null ? "" : "</ul>"}<h3 class="tl-day">${d}</h3><ul class="feed tl">`;
      day = d;
    }
    const chip = i.chip ? `<span class="pill pill-${i.chip.tone}">${i.chip.text}</span>` : "";
    html += `
      <li class="feed-item">
        <span class="feed-dot ${i.tone || ""}">${ICON[i.icon] || ICON.spark}</span>
        <div class="feed-body"><div class="tl-title">${i.title}${chip}</div><div class="feed-meta">${[fmtTime(i.ts), ...i.meta].filter(Boolean).join(" · ")}</div></div>
        <span class="feed-amt ${i.amtCls || ""}">${i.amt || ""}</span>
      </li>`;
  }
  html += "</ul>";
  if (items.length > shown.length) html += `<button type="button" class="link-btn" data-more>Show ${items.length - shown.length} earlier</button>`;
  else if (timelineAll && items.length > TIMELINE_LIMIT) html += `<button type="button" class="link-btn" data-more>Show less</button>`;
  $("timeline").innerHTML = html;
}

function runResultHtml(r, sym) {
  const [tone, head] = { redeemed: ["ok", "Redeemed"], approval_requested: ["accent", "Needs your signature"], nothing: ["mute", "Nothing redeemed"] }[r.outcome] || ["mute", "Done"];
  const lines = (r.actions || [])
    .map((x) => {
      const what = rewardLabel(x.reward_id, x.quantity);
      if (x.status === "redeemed") return `<li>${what} · −${fmtNum(x.amount)} ${sym} · ${txLink(x.transfer_tx)}</li>`;
      if (x.status === "approval_requested") return `<li>${what} · ${fmtNum(x.amount)} ${sym} is waiting for your signature</li>`;
      return `<li>${what} refused: ${refusalText(x.code)}</li>`;
    })
    .join("");
  return `
    <div class="reply">
      <div class="reply-head">
        <span class="reply-avatar">${ICON.spark}</span>
        <span class="pill pill-${tone}">${head}</span>
        <span class="feed-meta">${esc(r.model)} · ${(r.ms / 1000).toFixed(1)} s · ${r.toolCalls} tool calls</span>
      </div>
      ${r.finalText ? `<p class="reply-text">${esc(r.finalText)}</p>` : ""}
      ${lines ? `<ul class="reply-actions">${lines}</ul>` : ""}
      <div class="feed-meta">Trace sha-256 <span class="mono">${esc(String(r.traceSha256).slice(0, 12))}…</span> recorded on the audit topic</div>
    </div>`;
}

// Runs one action with the screen locked, then re-reads the chain. The mirror node trails consensus
// by a few seconds, so the state is read twice.
async function agentAction(resultId, fn) {
  if (agentBusy) return;
  if (!live) {
    $(resultId).innerHTML = '<div class="msg">Read-only snapshot. Start the server with <code>npm run web</code>.</div>';
    return;
  }
  agentBusy = true;
  renderMember();
  const el = $(resultId);
  try {
    await fn(el);
    await sleep(2500);
  } catch (err) {
    el.innerHTML = `<div class="msg err">${esc(err.message)}</div>`;
  } finally {
    agentBusy = false;
    agentRunning = false;
    await refresh();
    setTimeout(() => !agentBusy && refresh(), 5000);
  }
}

async function refresh() {
  try {
    await fetchAll();
  } catch {
    setStatus("Mirror node unreachable");
  }
  renderActive();
}

function bindAgent() {
  const view = $("view-member");
  const sym = () => state.token.symbol;

  view.addEventListener("click", (e) => {
    const filter = e.target.closest("[data-filter]");
    if (filter) {
      timelineFilter = filter.dataset.filter;
      timelineAll = false;
      renderTimeline(sym());
      return;
    }
    if (e.target.closest("[data-more]")) {
      timelineAll = !timelineAll;
      renderTimeline(sym());
      return;
    }

    const act = e.target.closest("[data-act]");
    if (act) {
      const action = act.dataset.act;
      agentAction("delegation-result", async (el) => {
        el.innerHTML = '<div class="msg">Signing with your key and waiting for consensus…</div>';
        const r = await postJSON("/api/agent/delegation", { action });
        const done = { granted: "Budget delegated.", paused: "Agent paused.", revoked: "Budget revoked." }[r.action];
        el.innerHTML = `<div class="msg ok"><div><strong>${done}</strong> The allowance is now ${fmtNum(r.budget)} ${sym()}. <a href="${esc(r.hashscan)}" target="_blank" rel="noopener">transaction ↗</a></div></div>`;
      });
      return;
    }

    const dec = e.target.closest("[data-decision]");
    if (dec) {
      const { decision, schedule: scheduleId } = dec.dataset;
      agentAction("approval-result", async (el) => {
        el.innerHTML = `<div class="msg">${decision === "sign" ? "Signing the scheduled payment with your key…" : "Recording your answer on the audit topic…"}</div>`;
        const r = await postJSON("/api/agent/approval", { scheduleId, decision });
        el.innerHTML =
          r.result === "declined"
            ? '<div class="msg"><div><strong>Declined.</strong> Nothing moved. Without your signature the payment cannot execute, and it expires on its own.</div></div>'
            : `<div class="msg ok"><div><strong>Signed.</strong> ${r.result === "already_executed" ? "The payment had already executed." : "Yours was the missing signature, so the network executed the payment."} ${r.hashscan ? `<a href="${esc(r.hashscan)}" target="_blank" rel="noopener">transaction ↗</a>` : ""}</div></div>`;
      });
      return;
    }

    const model = e.target.closest("[data-model]");
    if (model && !model.disabled) {
      agentModel = model.dataset.model;
      renderComposer();
    }
  });

  const form = $("agent-form");
  const box = form.querySelector("textarea");
  $("agent-suggest").addEventListener("click", (e) => {
    if (e.target.tagName !== "BUTTON" || box.disabled) return;
    box.value = e.target.textContent;
    box.focus();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const instruction = box.value.trim();
    if (!instruction || agentBusy) return;
    agentRunning = live;
    agentAction("agent-result", async (el) => {
      el.innerHTML = `<div class="reply is-loading"><div class="reply-head"><span class="reply-avatar">${ICON.spark}</span><span class="feed-meta">Reading your wallet and the catalog…</span></div></div>`;
      const r = await postJSON("/api/agent/run", { instruction, model: agentModel });
      el.innerHTML = runResultHtml(r, sym());
    });
  });

  // Keeps the approval countdown and the budget current while the Member view is open.
  setInterval(async () => {
    if (!live || agentBusy || document.hidden || currentView() !== "member" || !state.agent?.enabled) return;
    try {
      const next = await getJSON("/api/agent/state");
      if (agentBusy) return;
      state.agent = next;
      renderMember();
    } catch {
      // keep what is on screen
    }
  }, 30000);
}

// ---------- platform view ----------
function renderPlatform() {
  const token = state.token;
  const sym = token.symbol;
  const decimals = parseInt(token.decimals);

  const fractional = token.custom_fees?.fractional_fees || [];
  const feesHtml = fractional.length
    ? fractional
        .map((f) => {
          const pct = ((parseInt(f.amount.numerator) / parseInt(f.amount.denominator)) * 100).toFixed(2);
          return `${pct}% → ${f.collector_account_id} <span class="muted">(${f.net_of_transfers ? "exclusive" : "inclusive"})</span>`;
        })
        .join("<br />")
    : "none";

  $("token-card").innerHTML = `
    <dl class="spec">
      <dt>Name</dt><dd>${token.name} (${sym})</dd>
      <dt>Token ID</dt><dd class="mono">${cfg.tokenId}</dd>
      <dt>Type</dt><dd class="mono">${token.type}</dd>
      <dt>Decimals</dt><dd>${decimals}</dd>
      <dt>Total supply</dt><dd>${fmtNum(fmtUnits(token.total_supply, decimals))} ${sym}</dd>
      <dt>Supply type</dt><dd class="mono">${token.supply_type}</dd>
      <dt>Treasury</dt><dd class="mono">${token.treasury_account_id}</dd>
      <dt>Custom fees</dt><dd>${feesHtml}</dd>
      <dt>Audit topic</dt><dd class="mono">${cfg.topicId}</dd>
    </dl>`;

  const accounts = [
    { label: "Operator", id: cfg.operator, role: "payer / platform pool", key: "operator" },
    { label: "Merchant", id: cfg.merchant, role: "treasury + fee collector", key: "merchant" },
    { label: "Customer", id: cfg.customer, role: "loyalty recipient", key: "customer" },
  ];
  $("balances").innerHTML = accounts
    .map((a) => {
      const acc = state.accounts[a.key];
      return `
        <div class="card account">
          <div>
            <h3>${a.label}</h3>
            <p class="feed-meta"><span class="mono">${a.id}</span> · ${a.role}</p>
          </div>
          <div class="account-bal">
            <div><strong>${fmtNum(tokenBalanceOf(acc))}</strong> ${sym}</div>
            <div class="feed-meta">${fmtHbar(acc.balance.balance)}</div>
          </div>
        </div>`;
    })
    .join("");

  $("transfers").innerHTML = state.transfers.length
    ? `<table>
        <thead><tr><th>Consensus timestamp</th><th>Token movements</th><th>Assessed custom fees</th></tr></thead>
        <tbody>${state.transfers
          .map((tx) => {
            const moves =
              (tx.token_transfers || [])
                .filter((t) => t.token_id === cfg.tokenId)
                .map((t) => `<div><span class="mono">${t.account}</span> <strong class="${parseInt(t.amount) >= 0 ? "pos" : ""}">${parseInt(t.amount) >= 0 ? "+" : "−"}${fmtUnits(String(t.amount).replace("-", ""), 6)}</strong></div>`)
                .join("") || `<span class="muted">no ${sym} movement</span>`;
            const fees =
              (tx.assessed_custom_fees || [])
                .map((f) => `<div><strong>${fmtUnits(f.amount, 6)} ${sym}</strong> → <span class="mono">${f.collector_account_id}</span><div class="feed-meta">effective payer: ${(f.effective_payer_account_ids || []).join(", ") || "—"}</div></div>`)
                .join("") || '<span class="muted">none (exemption)</span>';
            return `<tr><td class="mono">${fmtTs(tx.consensus_timestamp)}</td><td>${moves}</td><td>${fees}</td></tr>`;
          })
          .join("")}</tbody>
      </table>`
    : '<p class="empty">No transfers yet.</p>';

  $("topic-messages").innerHTML = state.messages.length
    ? `<table>
        <thead><tr><th>Seq</th><th>Consensus timestamp</th><th>Payload</th></tr></thead>
        <tbody>${state.messages
          .map((m) => {
            const p = decodeMessage(m);
            const body = p
              ? `<span class="tag ${p.event === "reward" ? "on" : ""}">${p.event || "event"}</span><pre>${JSON.stringify(p, null, 2)}</pre>`
              : '<span class="muted">(not JSON)</span>';
            return `<tr><td class="mono">#${m.sequence_number}</td><td class="mono">${fmtTs(m.consensus_timestamp)}</td><td>${body}</td></tr>`;
          })
          .join("")}</tbody>
      </table>`
    : '<p class="empty">No messages yet.</p>';
}

// ---------- router ----------
function currentView() {
  const hash = location.hash.replace("#", "");
  return VIEWS.includes(hash) ? hash : DEFAULT_VIEW;
}

function renderActive() {
  if (!state.token) return;
  const view = currentView();
  if (view === "home") renderHome();
  else if (view === "brand") renderBrand();
  else if (view === "member") renderMember();
  else renderPlatform();
}

function applyRoute() {
  const view = currentView();
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  for (const n of document.querySelectorAll(".nav-item")) {
    n.classList.toggle("active", n.dataset.view === view);
  }
  renderActive();
  window.scrollTo(0, 0);
}

window.addEventListener("hashchange", applyRoute);

// ---------- actions ----------
function bindAction(formId, endpoint, resultId, label) {
  const form = $(formId);
  const resultEl = $(resultId);
  const btn = form.querySelector('button[type="submit"]');
  const input = form.querySelector('input[name="amount"]');

  for (const q of form.querySelectorAll(".quick button")) {
    q.addEventListener("click", () => {
      input.value = q.dataset.amt;
      form.querySelectorAll(".quick button").forEach((b) => b.classList.toggle("on", b === q));
    });
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!live) {
      resultEl.innerHTML =
        '<div class="msg">Read-only snapshot. Start the server with <code>npm run web</code> to sign this on testnet.</div>';
      return;
    }
    const amount = Number(new FormData(form).get("amount"));
    btn.disabled = true;
    btn.textContent = "Submitting…";
    resultEl.innerHTML = '<div class="msg">Waiting for consensus…</div>';

    try {
      const data = await postJSON(endpoint, { amount });
      const sym = state.token.symbol;
      const feeLine = data.assessedFees.length
        ? data.assessedFees
            .map((f) => `<strong>${f.amount_human} ${sym}</strong> → ${f.collector} <span class="muted">(payer: ${f.effective_payers.join(", ") || "—"})</span>`)
            .join("<br />")
        : "none assessed (exemption applied)";

      resultEl.innerHTML = `
        <div class="msg ok">
          <div><strong>Confirmed.</strong></div>
          <div>Tx: <a href="${data.hashscan}" target="_blank" rel="noopener" class="mono">${data.transferTx}</a></div>
          <div>Fee: ${feeLine}</div>
          <div class="feed-meta">Audit message: ${data.messageTx}${data.topupTx ? ` · topup: ${data.topupTx}` : ""}</div>
        </div>`;

      await new Promise((r) => setTimeout(r, 1800)); // mirror node lags consensus by a few seconds
      await fetchAll();
      renderActive();
    } catch (err) {
      resultEl.innerHTML = `<div class="msg err">${err.message}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });
}

// ---------- chrome ----------
function setStatus(text) {
  $("status-text").textContent = text;
  $("header-status").classList.toggle("is-snapshot", !live);
}

function applyBranding() {
  const { name, symbol } = state.token;
  document.title = `${name} Loyalty`;
  document.querySelectorAll(".token-name").forEach((el) => (el.textContent = name));
  document.querySelectorAll(".token-sym").forEach((el) => (el.textContent = symbol));
}

// ---------- boot ----------
async function main() {
  live = !new URLSearchParams(location.search).has("snapshot");
  if (live) {
    try {
      cfg = await getJSON("/api/config");
    } catch {
      live = false; // no server behind the page: fall back to the snapshot
    }
  }
  if (!live) cfg = window.SNAPSHOT.cfg;
  API = `${cfg.mirrorNode}/api/v1`;

  $("hashscan-link").href = `https://hashscan.io/testnet/token/${cfg.tokenId}`;
  $("mirror-url").textContent = cfg.mirrorNode;
  bindAction("reward-form", "/api/reward", "reward-result", "Reward");
  bindAction("redeem-form", "/api/redeem", "redeem-result", "Redeem");
  bindAgent();

  if (!location.hash) history.replaceState(null, "", `${location.search}#${DEFAULT_VIEW}`);

  try {
    await fetchAll();
  } catch (err) {
    setStatus("Mirror node unreachable");
    throw err;
  }
  applyBranding();
  applyRoute();
}

main();
