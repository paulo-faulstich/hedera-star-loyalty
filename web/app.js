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
  return {
    count: rewards.length,
    rewarded,
    redeemed,
    redemptionRate: rewarded ? redeemed / rewarded : 0,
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
        <div class="kpi-hint">${fmtNum(s.redeemed)} of ${fmtNum(s.rewarded)} ${sym} redeemed</div>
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
function renderMember() {
  const sym = state.token.symbol;
  const balance = tokenBalanceOf(state.accounts.customer);
  const series = balanceSeries();
  const earned = series.reduce(
    (s, p, i) => s + Math.max(0, i ? p.bal - series[i - 1].bal : 0),
    0
  );
  const held = earned ? Number(balance) / earned : 0;
  $("member-dial").innerHTML = dial(held, balance, `${sym} balance`);
  $("member-note").innerHTML =
    `${Math.round(held * 100)}% of what you earned is still in your wallet.<br /><span class="mono">${cfg.customer}</span>`;

  const requests = approvalRequests();
  const items = state.messages
    .map((m) => ({ m, mv: memberMovement(decodeMessage(m), requests) }))
    .filter(({ mv }) => mv)
    .map(({ m, mv }) => {
      const amt = fmtNum(mv.amt);
      const meta = fmtRelativeTs(m.consensus_timestamp);
      if (mv.kind === "agent_redeem")
        return { accent: false, line: `Your agent redeemed ${rewardLabel(mv.reward, mv.quantity)}`, meta, amt: `−${amt} ${sym}` };
      if (mv.kind === "approved")
        return { accent: false, line: `You signed your agent's request: ${rewardLabel(mv.reward, mv.quantity)}`, meta, amt: `−${amt} ${sym}` };
      if (mv.dir === "out")
        return { accent: false, line: "You redeemed with the brand", meta, amt: `−${amt} ${sym}` };
      return { accent: true, line: mv.kind === "reward" ? "You earned a reward from the brand" : "You received a loyalty bonus", meta, amt: `+${amt} ${sym}` };
    });
  $("member-activity").innerHTML = feed(
    items,
    `No activity yet. Once you earn or redeem ${sym}, it shows up here.`
  );

  renderAgent();
}

// ---------- member agent ----------
let agentBusy = false; // one member or agent action at a time
let agentRunning = false;
let agentModel = "claude";

const TRIGGER = {
  per_request: "the per-request limit",
  daily: "the daily limit",
  budget: "what is left of the budget",
};
const triggerText = (list) => (list?.length ? list.map((t) => TRIGGER[t] || esc(t)).join(" and ") : "a limit");

function renderAgent() {
  const a = state.agent;
  const sym = state.token.symbol;
  const ready = !!(a?.enabled && a.wallet);
  $("agent-row").hidden = !ready;
  $("agent-chip").hidden = !ready;
  if (!ready) {
    const why = !live
      ? "Read-only snapshot. Start the server with <code>npm run web</code> to delegate a budget and use the agent."
      : a?.error
        ? `The agent state could not be read: ${esc(a.error)}`
        : "No agent account in <code>.env</code> yet. Run <code>npm run agent:create</code> and restart the server.";
    $("approval-card").hidden = true;
    $("delegation-tag").textContent = "Unavailable";
    $("delegation-tag").className = "tag";
    $("delegation-body").innerHTML = `<p class="note">${why}</p>`;
    return;
  }

  const { delegation: d, wallet: w, policy: pol } = a;
  const dis = agentBusy ? "disabled" : "";
  $("agent-chip").textContent = `Agent · ${a.agent}`;
  $("agent-chip").href = `https://hashscan.io/testnet/account/${a.agent}`;

  // delegation and limits
  const active = d.status === "active";
  const total = active ? Math.max(d.budget, w.budgetLeft) : 0;
  const pct = total ? (w.budgetLeft / total) * 100 : 0;
  const tag = { active: "Active", paused: "Paused", revoked: "Revoked", none: "Not delegated" }[d.status];
  $("delegation-tag").textContent = tag;
  $("delegation-tag").className = `tag ${active ? "on" : ""}`;

  const headline = active
    ? `<span><strong>${fmtNum(w.budgetLeft)}</strong> of ${fmtNum(total)} ${sym} left</span>`
    : d.status === "paused"
      ? `<span><strong>Paused</strong> ${fmtNum(d.resumeBudget)} ${sym} on hold</span>`
      : `<span><strong>No budget delegated</strong></span>`;

  const grant = `<button type="button" class="btn btn-accent btn-sm" data-act="grant" ${dis}>Delegate ${pol.budget} ${sym}</button>`;
  const revoke = `<button type="button" class="btn btn-sm" data-act="revoke" ${dis}>Revoke</button>`;
  let buttons;
  if (active && w.budgetLeft > 0) buttons = `<button type="button" class="btn btn-sm" data-act="pause" ${dis}>Pause</button>${revoke}`;
  else if (active) buttons = `${grant.replace("Delegate", "Renew")}${revoke}`;
  else if (d.status === "paused" && d.resumeBudget > 0)
    buttons = `<button type="button" class="btn btn-accent btn-sm" data-act="resume" ${dis}>Resume with ${fmtNum(d.resumeBudget)} ${sym}</button>${revoke}`;
  else buttons = grant;

  $("delegation-body").innerHTML = `
    <div class="budget ${active ? "" : "is-off"}">
      <div class="budget-top">${headline}<span>${fmtNum(w.spentToday)} of ${pol.daily} ${sym} spent today</span></div>
      <div class="meter"><i style="width:${pct.toFixed(1)}%"></i></div>
    </div>
    <div class="tri limits">
      <div class="tri-cell"><span class="tri-value">${pol.budget} ${sym}</span><span class="tri-label">Budget, held by the network</span></div>
      <div class="tri-cell"><span class="tri-value">${pol.perRequest} ${sym}</span><span class="tri-label">Per request</span></div>
      <div class="tri-cell"><span class="tri-value">${pol.daily} ${sym}</span><span class="tri-label">Per day</span></div>
    </div>
    <div class="btn-row">${buttons}</div>
    <p class="note">The budget is an HTS allowance: the network refuses anything above it. Above the per-request or daily limit the agent can only prepare a payment for you to sign. Each change here is one transaction signed with your key.</p>`;

  // approval inbox
  const pa = w.pendingApproval;
  $("approval-card").hidden = !pa;
  if (pa) {
    const mins = Math.max(0, Math.round((Date.parse(pa.expires_at) - Date.now()) / 60000));
    $("approval-card").innerHTML = `
      <div class="card-head">
        <div>
          <p class="eyebrow">Waiting for your signature</p>
          <h2 class="card-title">${rewardLabel(pa.reward_id, pa.quantity)}</h2>
        </div>
        <div class="approval-amt">${fmtNum(pa.amount)} <span>${sym}</span></div>
      </div>
      <p class="card-sub">Your agent asked for this, and it is above ${triggerText(pa.triggers)}. Nothing has moved: it prepared a scheduled payment to the brand that only your signature can execute. Expires in ${mins} min.</p>
      <div class="btn-row">
        <button type="button" class="btn btn-accent btn-sm" data-decision="sign" data-schedule="${esc(pa.schedule_id)}" ${dis}>Approve and sign</button>
        <button type="button" class="btn btn-sm" data-decision="decline" data-schedule="${esc(pa.schedule_id)}" ${dis}>Decline</button>
        <a class="chip" href="https://hashscan.io/testnet/schedule/${esc(pa.schedule_id)}" target="_blank" rel="noopener">Schedule ${esc(pa.schedule_id)} ↗</a>
      </div>`;
  }

  // request box
  const models = a.models || [];
  if (!models.find((m) => m.id === agentModel)?.available) agentModel = models.find((m) => m.available)?.id || agentModel;
  $("agent-models").innerHTML = models
    .map((m) => {
      const name = m.id === "claude" ? "Claude" : "Qwen, local";
      const title = m.available ? esc(m.label) : "Add ANTHROPIC_API_KEY to .env to use Claude";
      return `<button type="button" data-model="${m.id}" class="${m.id === agentModel ? "on" : ""}" title="${title}" ${m.available && !agentBusy ? "" : "disabled"}>${name}</button>`;
    })
    .join("");
  $("agent-submit").disabled = agentBusy;
  $("agent-submit").textContent = agentRunning ? "Agent is working…" : "Ask the agent";

  // activity, from the audit topic
  const all = agentFeedItems(a.agent, sym);
  const shown = all.slice(0, 8);
  $("agent-activity").innerHTML =
    feed(shown, "Nothing yet. Delegate a budget and send a request.") +
    (all.length > shown.length
      ? `<p class="feed-more">${all.length - shown.length} earlier events on the <a href="https://hashscan.io/testnet/topic/${cfg.topicId}" target="_blank" rel="noopener">audit topic ↗</a></p>`
      : "");
}

function agentFeedItems(agentId, sym) {
  const requests = approvalRequests();
  const join = (...parts) => parts.filter(Boolean).join(" · ");
  return state.messages
    .map((m) => ({ m, p: decodeMessage(m) }))
    .filter(({ p }) => p && String(p.event).startsWith("agent_") && p.agent === agentId)
    .map(({ m, p }) => {
      const when = fmtRelativeTs(m.consensus_timestamp);
      switch (p.event) {
        case "agent_delegation":
          if (p.action === "granted")
            return { icon: "key", accent: true, line: `You delegated a budget of ${fmtNum(p.budget)} ${sym}`, meta: join(when, txLink(p.tx_id)), amt: "" };
          return {
            icon: p.action === "paused" ? "pause" : "x",
            line: p.action === "paused" ? "You paused the agent" : "You revoked the delegation",
            meta: join(when, "allowance set to 0", txLink(p.tx_id)),
            amt: "",
          };
        case "agent_redeem":
          return {
            icon: "down",
            line: `Agent redeemed ${rewardLabel(p.reward_id, p.quantity)}`,
            meta: join(when, `budget left ${fmtNum(p.budget_left)} ${sym}`, txLink(p.transfer_tx)),
            amt: `−${fmtNum(p.amount)} ${sym}`,
          };
        case "agent_approval_requested":
          return {
            icon: "clock",
            tone: "tone",
            line: `Agent asked for your signature: ${rewardLabel(p.reward_id, p.quantity)}`,
            meta: join(when, `above ${triggerText(p.triggers)}`, `<a href="https://hashscan.io/testnet/schedule/${esc(p.schedule_id)}" target="_blank" rel="noopener">schedule ↗</a>`),
            amt: `${fmtNum(p.amount)} ${sym}`,
            soft: true,
          };
        case "agent_approval_resolved": {
          const r = requests.get(p.schedule_id);
          const what = r ? `: ${rewardLabel(r.reward_id, r.quantity)}` : "";
          if (p.result === "signed")
            return { icon: "check", accent: true, line: `You signed the payment${what}`, meta: join(when, txLink(p.transfer_tx)), amt: r ? `−${fmtNum(r.amount)} ${sym}` : "" };
          return { icon: "x", line: `You declined the request${what}`, meta: join(when, "nothing moved"), amt: "" };
        }
        case "agent_refused":
          return {
            icon: "shield",
            tone: "neg",
            line: `Request refused: ${rewardLabel(p.reward_id, p.quantity)}`,
            meta: join(when, `<span class="mono">${esc(p.code)}</span>`),
            amt: "",
          };
        case "agent_run":
          return {
            icon: "spark",
            line: `Run closed: ${esc(String(p.outcome || "").replace(/_/g, " "))}`,
            meta: join(when, esc(p.model || "no model"), `${Number(p.tool_calls) || 0} tool calls`, `trace <span class="mono">${esc(String(p.trace_sha256 || "").slice(0, 10))}…</span>`),
            amt: "",
          };
        default:
          return { icon: "spark", line: esc(p.event.replace(/_/g, " ")), meta: when, amt: "" };
      }
    });
}

function runResultHtml(r, sym) {
  const head = { redeemed: "Redeemed.", approval_requested: "Needs your signature.", nothing: "Nothing was spent." }[r.outcome] || "Done.";
  const cls = r.outcome === "redeemed" ? "ok" : r.outcome === "approval_requested" ? "wait" : "";
  const lines = (r.actions || [])
    .map((x) => {
      const what = rewardLabel(x.reward_id, x.quantity);
      if (x.status === "redeemed") return `<div>${what} · ${fmtNum(x.amount)} ${sym} · ${txLink(x.transfer_tx)}</div>`;
      if (x.status === "approval_requested")
        return `<div>${what} · ${fmtNum(x.amount)} ${sym} is above ${triggerText(x.triggers)}. Nothing has moved yet.</div>`;
      return `<div>Refused: ${what} · <span class="mono">${esc(x.code)}</span></div>`;
    })
    .join("");
  return `
    <div class="msg ${cls}">
      <div><strong>${head}</strong></div>
      ${lines}
      ${r.finalText ? `<div class="agent-say">${esc(r.finalText)}</div>` : ""}
      <div class="feed-meta">${esc(r.model)} · ${r.toolCalls} tool calls · ${(r.ms / 1000).toFixed(1)} s · trace sha-256 <span class="mono">${esc(String(r.traceSha256).slice(0, 12))}…</span> on the audit topic</div>
    </div>`;
}

// Runs one action with the panel locked, then re-reads the chain. The mirror node trails consensus
// by a few seconds, so the state is read twice.
async function agentAction(resultId, fn) {
  if (agentBusy) return;
  if (!live) {
    $(resultId).innerHTML = '<div class="msg">Read-only snapshot. Start the server with <code>npm run web</code>.</div>';
    return;
  }
  agentBusy = true;
  renderAgent();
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
    const act = e.target.closest("[data-act]");
    if (act) {
      const action = act.dataset.act;
      agentAction("delegation-result", async (el) => {
        el.innerHTML = '<div class="msg">Signing with your key and waiting for consensus…</div>';
        const r = await postJSON("/api/agent/delegation", { action });
        const done = { granted: "Budget delegated.", paused: "Agent paused.", revoked: "Delegation revoked." }[r.action];
        el.innerHTML = `
          <div class="msg ok">
            <div><strong>${done}</strong> The allowance is now ${fmtNum(r.budget)} ${sym()}.</div>
            <div>Tx: <a href="${esc(r.hashscan)}" target="_blank" rel="noopener" class="mono">${esc(r.txId)}</a></div>
          </div>`;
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
            ? '<div class="msg"><div><strong>Declined.</strong> Nothing moved. Without your signature the schedule cannot execute and it expires on its own.</div></div>'
            : `<div class="msg ok"><div><strong>Signed.</strong> ${r.result === "already_executed" ? "The payment had already executed." : "Your signature was the missing one, so the network executed the payment."} ${r.hashscan ? `<a href="${esc(r.hashscan)}" target="_blank" rel="noopener">transaction ↗</a>` : ""}</div></div>`;
      });
      return;
    }

    const model = e.target.closest("[data-model]");
    if (model && !model.disabled) {
      agentModel = model.dataset.model;
      renderAgent();
    }
  });

  const form = $("agent-form");
  const box = form.querySelector("textarea");
  $("agent-suggest").addEventListener("click", (e) => {
    if (e.target.tagName !== "BUTTON") return;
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
      el.innerHTML = '<div class="msg">The agent is reading your wallet and the catalog…</div>';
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
      renderAgent();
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
