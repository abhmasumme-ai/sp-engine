"use strict";

const API_BASE = location.origin;
const WS_URL = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
const REDUCE = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);

/* ---------- tiny helpers (DOM refs are cached once) ---------- */
const _el = Object.create(null);
const $ = id => _el[id] || (_el[id] = document.getElementById(id));
const on = (id, ev, fn) => { const e = $(id); if (e) e.addEventListener(ev, fn); };
const val = (id, v) => { const e = $(id); if (e) e.value = v; };
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
}[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

const S = {
  ws: null,
  detectedMelbetId: null,
  selectedEntityId: null,
  selectedFormat: null,
  selectedFixture: null,
  activeEntityId: null,
  lockedMelbetId: null,
  isLocked: false,
  isVerified: false,
  guardKilled: false,
  mulling: { delivery: false, batsman: false, wicket: false },
  workerLaunched: { delivery: false, batsman: false, wicket: false },
  currentOver: null,
  overDots: [],
  lastEventAt: 0,
  lags: [],
};

/* ============================================================
   Render engine — সব DOM লেখা এক frame-এ batch হয়, শুধু বদলালেই লেখে
   ============================================================ */
let P = {};          // pending UI changes (next frame)
let _raf = 0;
const V = {};        // last rendered text per key (diff cache)
const LQ = [];       // pending terminal lines
let _ballSeq = 0;

function sched() {
  if (_raf) return;
  _raf = document.hidden ? setTimeout(flush, 0) : requestAnimationFrame(flush);
}
function put(obj) { Object.assign(P, obj); sched(); }

function txt(id, key, v) {
  if (v === undefined || V[key] === v) return;
  const e = $(id);
  if (e) { e.textContent = v; V[key] = v; }
}

function flush() {
  _raf = 0;
  const p = P; P = {};
  txt("matchTeams", "teams", p.teams);
  txt("score", "score", p.score);
  txt("overTxt", "overTxt", p.overTxt);
  txt("overNo", "overNo", p.overNo);
  txt("status", "status", p.status);
  if (p.ball) drawBall(p.ball.kind, p.ball.label);
  if (p.dots) drawDots();
  if (p.bars) {
    if (p.bars.click != null) drawBar("barClick", "barClickTxt", p.bars.click);
    if (p.bars.odds != null) drawBar("barOdds", "barOddsTxt", p.bars.odds);
  }
  if (p.lag) {
    txt("lgR", "lgR", p.lag.r);
    txt("lgB", "lgB", p.lag.b);
  }
  if (LQ.length) flushLog();
}

/* ---------- terminal (batched, scroll শুধু নিচে থাকলে follow করে) ---------- */
function log(msg, err) {
  LQ.push({ t: new Date().toLocaleTimeString(), msg, err: !!err });
  sched();
}
function flushLog() {
  const t = $("terminal");
  if (!t) { LQ.length = 0; return; }
  const stick = t.scrollHeight - t.scrollTop - t.clientHeight < 48;
  const frag = document.createDocumentFragment();
  for (const l of LQ.splice(0)) {
    const li = document.createElement("li");
    if (l.err) li.className = "err";
    li.textContent = `[${l.t}] ${l.msg}`;
    frag.appendChild(li);
  }
  t.appendChild(frag);
  while (t.childElementCount > 300) t.firstElementChild.remove();
  if (stick) t.scrollTop = t.scrollHeight;
}

async function postJson(path, body) {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    return await res.json();
  } catch (e) {
    log(`# API Error: ${e.message}`, true);
    return null;
  }
}

/* ---------- Ball ---------- */
const BALL_KINDS = new Set(["four", "six", "wicket", "dot", "run", "noball", "wide", "overdone", "freehit", "idle", "msg", "raw"]);

function setBall(kind, value) {
  put({ ball: { kind: BALL_KINDS.has(kind) ? kind : "run", label: String(value ?? ""), seq: ++_ballSeq } });
}

function drawBall(kind, label) {
  const el = $("ball");
  if (!el) return;
  const cls = "ball " + kind;
  if (el.className !== cls) el.className = cls;
  const sp = el.firstElementChild;
  if (sp && sp.tagName === "SPAN") {
    if (sp.textContent !== label) sp.textContent = label;
  } else {
    el.textContent = label;
  }
  if (!REDUCE && kind !== "idle" && el.animate) {
    el.animate(
      [{ transform: "scale(1.07)" }, { transform: "scale(1)" }],
      { duration: 160, easing: "ease-out" }
    );
  }
}

function classifyEventText(ev) {
  const e = String(ev || "").trim().toLowerCase();
  if (!e) return { kind: "idle", label: "-" };
  if (/^(w|wicket|out|bowled|lbw|caught|stumped|run ?out)/.test(e)) return { kind: "wicket", label: "W" };
  if (/^(nb|no ?ball)/.test(e)) return { kind: "noball", label: String(ev).toUpperCase() };
  if (/^(wd|wide)/.test(e)) return { kind: "wide", label: String(ev).toUpperCase() };
  if (/^6$|^six/.test(e)) return { kind: "six", label: "6" };
  if (/^4$|^four/.test(e)) return { kind: "four", label: "4" };
  if (/^0$|^dot/.test(e)) return { kind: "dot", label: "0" };
  if (/^\d+$/.test(e)) return { kind: "run", label: String(parseInt(e, 10)) };
  return { kind: "raw", label: String(ev).slice(0, 60) };
}

/* ---------- Over dots (৬টা node একবারই বানানো, শুধু বদলালে update) ---------- */
const DOT_NODES = [];
const DOT_MAP = {
  d: ["od d", "0"], f: ["od f", "4"], s: ["od s", "6"], w: ["od w", "W"],
  x: ["od x", "!"], r: ["od", "•"], e: ["od e", "·"],
};

function drawDots() {
  const c = $("overDots");
  if (!c) return;
  if (!DOT_NODES.length) {
    for (let i = 0; i < 6; i++) {
      const d = document.createElement("div");
      d._k = "";
      c.appendChild(d);
      DOT_NODES.push(d);
    }
  }
  for (let i = 0; i < 6; i++) {
    const k = S.overDots[i] || "e";
    const n = DOT_NODES[i];
    if (n._k !== k) {
      const m = DOT_MAP[k] || DOT_MAP.e;
      n.className = m[0];
      n.textContent = m[1];
      n._k = k;
    }
  }
}

function updateOverDots(over, ball, kind) {
  if (over == null) return;
  if (S.currentOver !== over) {
    S.currentOver = over;
    S.overDots = [];
  }
  const idx = Math.max(0, Math.min(5, (ball || 1) - 1));
  S.overDots[idx] =
    kind === "wicket" ? "w" :
    kind === "six" ? "s" :
    kind === "four" ? "f" :
    kind === "dot" ? "d" :
    (kind === "noball" || kind === "wide") ? "x" : "r";
  put({ dots: true });
}

/* ---------- Bars / latency ---------- */
function drawBar(barId, txtId, ms) {
  const h = Math.min(90, Math.max(4, ms / 5));
  const b = $(barId), t = $(txtId);
  if (b) b.style.height = `${h}px`;
  if (t) t.textContent = `${ms}ms`;
}
function updateOddsBar(lag) {
  if (lag == null) return;
  const bars = P.bars || (P.bars = {});
  bars.odds = lag;
  S.lags.push(lag);
  if (S.lags.length > 20) S.lags.shift();
  const avg = Math.round(S.lags.reduce((a, b) => a + b, 0) / S.lags.length);
  put({ lag: { r: `${lag}ms`, b: `${avg}ms` } });
}
function updateClickBar(ms) {
  if (ms == null) return;
  const bars = P.bars || (P.bars = {});
  bars.click = ms;
  sched();
}

/* ---------- Entity status ---------- */
function setEntityStatus(state, msgs) {
  const el = $("entityStatus");
  if (!el) return;
  if (state === "connected") {
    el.textContent = `● Connected${msgs ? ` (${msgs})` : ""}`;
    el.style.color = "var(--green)";
  } else if (state === "connecting") {
    el.textContent = "◐ Connecting…";
    el.style.color = "var(--yellow)";
  } else {
    el.textContent = `○ ${state || "Disconnected"}`;
    el.style.color = "var(--yellow)";
  }
}

/* ---------- Kill-switch (guard) UI ---------- */
const killBtn = () => $("bKill") || $("bRestart");

function setGuard(killed) {
  S.guardKilled = !!killed;
  const b = killBtn();
  if (!b) return;
  b.style.background = killed ? "var(--red)" : "";
  b.style.borderColor = killed ? "var(--red)" : "";
  b.style.color = killed ? "#fff" : "";
  b.title = killed ? "Kill-switch ON — click to resume" : "Kill-switch: stop all bets";
  b.innerHTML = killed ? '<i class="fa-solid fa-play"></i>' : '<i class="fa-solid fa-ban"></i>';
}

/* ---------- Lock / verified UI ---------- */
function setLock(isOn) {
  S.isLocked = isOn;
  const b = $("lockBtn");
  if (!b) return;
  if (isOn) {
    b.className = "lock-btn locked";
    b.innerHTML = '<i class="fa-solid fa-lock"></i> UNLOCK';
  } else {
    b.className = "lock-btn unlocked";
    b.innerHTML = '<i class="fa-solid fa-lock-open"></i> LOCK';
    setVerified(false);
  }
}

function setVerified(isOn) {
  S.isVerified = isOn;
  const b = $("verifyBtn");
  if (b) {
    b.classList.toggle("verified", isOn);
    b.textContent = isOn ? "VERIFIED ✓" : "VERIFY";
  }
  syncActive();
}

/* ACTIVE button + fixture row marker */
function syncActive() {
  const b = $("activeBtn");
  if (b) b.classList.toggle("on", !!(S.isVerified && S.activeEntityId));
  fxMarkActive();
}

/* ---------- Reset UI ---------- */
function resetUiState(msg) {
  setLock(false);
  setVerified(false);
  S.lockedMelbetId = null;
  S.detectedMelbetId = null;
  S.activeEntityId = null;
  S.selectedEntityId = null;
  S.selectedFormat = null;
  S.selectedFixture = null;
  S.mulling = { delivery: false, batsman: false, wicket: false };
  val("matchKey", "");
  val("entityKey", "");
  val("type", "");
  val("matchUrl", "");
  S.currentOver = null;
  S.overDots = [];
  put({
    status: msg || "Waiting for data...",
    teams: "-- vs --",
    score: "0 - 0",
    overTxt: "0.0 OVER",
    overNo: "-- OVER",
    dots: true,
  });
  setBall("idle", "-");
  document.querySelectorAll("input.radio-look[data-kind]").forEach(cb => {
    cb.checked = false;
    const t = $(cb.dataset.target);
    if (t) t.hidden = true;
  });
  document.querySelectorAll(".mulling-btn").forEach(b => b.classList.remove("on"));
  fxMarkSelected();
  syncActive();
}

/* ---------- Ball event from entity ---------- */
function handleEntityBallEvent(m, isSnapshot = false) {
  const p = classifyEventText(m.event);
  const upd = {
    ball: { kind: BALL_KINDS.has(p.kind) ? p.kind : "run", label: p.label, seq: ++_ballSeq },
    status: isSnapshot ? "Preview • last known" : "Entity Push • Live",
  };
  if (!isSnapshot) {
    const now = Date.now();
    if (S.lastEventAt) updateClickBar(Math.min(300, now - S.lastEventAt));
    S.lastEventAt = now;
  }
  if (m.over_number != null) {
    upd.overTxt = `${m.over_number}.${m.ball_number || 0} OVER`;
    upd.overNo = `OVER ${m.over_number}`;
  }
  if (m.score) upd.score = m.score;
  if (m.teams) upd.teams = m.teams;
  put(upd);
  updateOverDots(m.over_number, m.ball_number, p.kind);
  if (m.lag_ms != null) updateOddsBar(m.lag_ms);
  if (!isSnapshot) {
    log(`[Ball] ${m.over_number ?? "?"}.${m.ball_number ?? "?"} ${m.event || "-"} ${m.lag_ms != null ? `(lag=${m.lag_ms}ms)` : ""}`);
    if (m.entity_match_id) fxMarkLive(m.entity_match_id);
  }
}

/* ফিক্সচার প্রিভিউ করলে ভিউপোর্ট রিসেট করে ওই ম্যাচের শেষ জানা অবস্থা দেখায় (বেট হয় না) */
function applySnapshot(m) {
  S.currentOver = null;
  S.overDots = [];
  put({
    dots: true,
    status: "Preview • waiting for data...",
    teams: m.teams || "-- vs --",
    score: m.score || "0 - 0",
    overTxt: "0.0 OVER",
    overNo: "-- OVER",
  });
  setBall("idle", "-");
  if (m.event) {
    handleEntityBallEvent({
      ...m.event,
      teams: m.teams || m.event.teams,
      score: m.score || m.event.score,
    }, true);
  }
}

function setMulling(kind, onFlag) {
  S.mulling[kind] = onFlag;
  const cb = document.querySelector(`input.radio-look[data-kind="${kind}"]`);
  if (cb) {
    cb.checked = onFlag;
    const t = $(cb.dataset.target);
    if (t) t.hidden = !onFlag;
  }
  document.querySelectorAll(`.mulling-btn[data-kind="${kind}"]`).forEach(b => b.classList.toggle("on", onFlag));
}

/* ============================================================
   WebSocket — দ্রুত reconnect (0.5s → 4s), tab ফিরলেই সাথে সাথে
   ============================================================ */
let _wsDelay = 500;
let _wsTimer = 0;

function onWsMessage(ev) {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  switch (m.type) {
    case "entity_ball_event":           // hot path — সবার আগে
      handleEntityBallEvent(m);
      break;

    case "match_update": {
      const u = {};
      if (m.teams) u.teams = m.teams;
      if (m.score) u.score = m.score;
      if (m.over) u.overTxt = `${m.over} OVER`;
      if (m.overNo) u.overNo = m.overNo;
      if (m.status) u.status = m.status;
      put(u);
      if (m.ball) setBall(m.ballKind || "run", m.ball);
      if (m.entity_match_id && m.score) fxMarkLive(m.entity_match_id);
      break;
    }

    case "entity_push_status":
      setEntityStatus(m.status, m.messages);
      break;

    case "guard_status":
      setGuard(m.killed);
      break;

    case "browser_status":
      if (!m.main) {
        S.isLocked = false;
        S.lockedMelbetId = null;
        S.detectedMelbetId = null;
        S.activeEntityId = null;
        val("matchKey", "");
      } else if (m.match_key) {
        S.detectedMelbetId = m.match_key;
        val("matchKey", m.match_key);
      }
      if (m.locked) setLock(true);
      if (m.verified) setVerified(true);
      if (m.entity_key) {
        S.activeEntityId = m.entity_key;
        val("entityKey", m.entity_key);
      }
      S.workerLaunched.batsman = !!m.batsman;
      S.workerLaunched.wicket = !!m.wicket;
      syncActive();
      break;

    case "browser_closed":
      if (m.target === "main") {
        resetUiState("Browser closed");
        log("# ⚠️ Main browser closed — UI reset", true);
      } else {
        S.workerLaunched[m.target] = false;
        S.mulling[m.target] = false;
        log(`# ⚠️ ${m.target} browser closed`, true);
      }
      break;

    case "entity_active_match":
      S.activeEntityId = m.match_id;
      if (m.match_id) log(`# ✅ Active: entity=${m.match_id} melbet=${m.melbet_match_id}`);
      syncActive();
      break;

    case "match_id_detected":
      S.detectedMelbetId = m.match_id;
      if (!S.isLocked) val("matchKey", m.match_id);
      log(`# 🎯 Melbet match ${m.locked ? "(locked)" : "detected"}: ${m.match_id}`);
      break;

    case "verified":
      setVerified(true);
      log(`# ✅ Verified → melbet=${m.match_id} entity=${m.entity_match_id}`);
      break;

    case "unlocked":
      setLock(false);
      S.lockedMelbetId = null;
      S.activeEntityId = null;
      val("matchKey", S.detectedMelbetId || "");
      syncActive();
      break;

    case "entity_match_info":
      if (m.teams) put({ teams: m.teams });
      break;

    case "entity_snapshot":
      applySnapshot(m);
      break;

    case "mulling_status":
      setMulling(m.worker, !!m.enabled);
      break;

    case "worker_error":
      log(`# ⚠️ ${m.worker} error: ${m.message}`, true);
      break;
  }
}

function startLiveListener() {
  if (S.ws && S.ws.readyState <= 1) return;   // CONNECTING / OPEN
  clearTimeout(_wsTimer);
  const ws = new WebSocket(WS_URL);
  S.ws = ws;
  ws.onopen = () => { _wsDelay = 500; log("# WebSocket connected"); };
  ws.onmessage = onWsMessage;
  ws.onclose = () => {
    if (S.ws !== ws) return;
    log(`# WebSocket disconnected, retrying in ${(_wsDelay / 1000).toFixed(1)}s...`, true);
    setEntityStatus("disconnected");
    _wsTimer = setTimeout(startLiveListener, _wsDelay);
    _wsDelay = Math.min(_wsDelay * 2, 4000);
  };
  ws.onerror = () => {};
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && (!S.ws || S.ws.readyState > 1)) {
    _wsDelay = 500;
    startLiveListener();
  }
});

/* ============================================================
   Fixtures — Live / Upcoming / Finished tabs
   ============================================================ */
const FX_TABS = [
  { id: "live", label: "Live", empty: "No live matches right now" },
  { id: "upcoming", label: "Upcoming", empty: "No upcoming matches" },
  { id: "finished", label: "Finished", empty: "No finished matches" },
];
const FX_CACHE_KEY = "sp_fixtures_v1";
const FX_TAB_KEY = "sp_fixture_tab";

const FX = {
  map: new Map(),       // match_id -> fixture (with .cls)
  tab: "live",
  tabChosen: false,     // প্রথম load-এ auto-pick একবারই
  inflight: false,
  sig: "",              // last rendered rows signature (অপ্রয়োজনীয় re-render/flicker এড়াতে)
};

function fxClass(status) {
  const s = String(status || "").toLowerCase();
  if (/not\s*started|upcoming|scheduled|fixture|yet to|preview|delayed/.test(s)) return "upcoming";
  if (/complete|finish|result|ended|abandon|cancel|no result|walkover|forfeit|closed|won|tied|draw/.test(s)) return "finished";
  if (/live|progress|start|break|innings|stumps|lunch|tea|drinks|play|rain|interrupt/.test(s)) return "live";
  return "upcoming";
}

function fxDate(d) {
  const s = String(d || "").replace("T", " ").trim();
  return s ? s.slice(0, 16) : "";
}

function fxIngest(list) {
  FX.map = new Map();
  for (const f of list || []) {
    if (!f || !f.match_id) continue;
    FX.map.set(String(f.match_id), { ...f, match_id: String(f.match_id), cls: fxClass(f.status) });
  }
}

function fxList(tab) {
  const arr = [];
  for (const f of FX.map.values()) if (f.cls === tab) arr.push(f);
  if (tab === "upcoming") arr.sort((a, b) => (a.date_start || "").localeCompare(b.date_start || "") || (a.title || "").localeCompare(b.title || ""));
  else if (tab === "finished") arr.sort((a, b) => (b.date_start || "").localeCompare(a.date_start || "") || (a.title || "").localeCompare(b.title || ""));
  else arr.sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  return arr;
}

function fxCounts() {
  const c = { live: 0, upcoming: 0, finished: 0 };
  for (const f of FX.map.values()) c[f.cls]++;
  return c;
}

function fxBuildUi() {
  const tag = $("activeBtn") && $("activeBtn").parentElement;
  if (!tag || $("fxTabs")) return;
  const wrap = document.createElement("div");
  wrap.className = "fx-tabs";
  wrap.id = "fxTabs";
  let h = "";
  for (const t of FX_TABS) {
    h += `<button type="button" class="fx-tab" data-tab="${t.id}"><span class="fx-dot"></span>${t.label}<span class="n">0</span></button>`;
  }
  h += `<span class="fx-meta" id="fxMeta"></span>`;
  h += `<button type="button" class="fx-refresh" id="refreshFixtures" title="Refresh fixtures"><i class="fa-solid fa-rotate"></i></button>`;
  wrap.innerHTML = h;
  tag.insertBefore(wrap, $("activeBtn"));

  wrap.addEventListener("click", e => {
    const b = e.target.closest(".fx-tab");
    if (b) fxSetTab(b.dataset.tab, true);
  });
  on("refreshFixtures", "click", loadFixtures);

  const tb = $("fixture");
  if (tb) {
    tb.addEventListener("click", e => {
      const tr = e.target.closest("tr[data-key]");
      if (tr) fxSelect(tr.dataset.key);
    });
  }
}

function fxRenderTabs() {
  const wrap = $("fxTabs");
  if (!wrap) return;
  const c = fxCounts();
  wrap.querySelectorAll(".fx-tab").forEach(b => {
    const id = b.dataset.tab;
    b.classList.toggle("on", id === FX.tab);
    b.classList.toggle("has", c[id] > 0);
    const n = b.querySelector(".n");
    if (n && n.textContent !== String(c[id])) n.textContent = c[id];
  });
}

function fxRow(f) {
  const sel = f.match_id === S.selectedEntityId ? " selected" : "";
  const act = f.match_id === S.activeEntityId ? " active-row" : "";
  const label = f.cls === "live" ? "LIVE" : String(f.status || (f.cls === "upcoming" ? "Upcoming" : "Completed")).toUpperCase();
  const when = f.cls !== "live" ? fxDate(f.date_start) : "";
  return `<tr data-key="${esc(f.match_id)}" class="${(sel + act).trim()}">` +
    `<td><code>${esc(f.match_id)}</code></td>` +
    `<td><strong>${esc(f.title)}</strong></td>` +
    `<td>${esc(f.format || "—")}</td>` +
    `<td><span class="st st-${f.cls}">${esc(label)}</span>${when ? `<span class="st-sub">${esc(when)}</span>` : ""}</td>` +
    `</tr>`;
}

function fxRenderRows(animate) {
  const tb = $("fixture");
  if (!tb) return;
  const list = fxList(FX.tab);
  const sig = FX.tab + "|" + list.map(f => `${f.match_id}~${f.title}~${f.format}~${f.status}~${f.date_start}`).join("^");
  if (sig === FX.sig) {          // ডেটা একই — শুধু selected/active চিহ্ন ঠিক করি
    fxMarkSelected();
    fxMarkActive();
    return;
  }
  FX.sig = sig;
  let html;
  if (!list.length) {
    const t = FX_TABS.find(x => x.id === FX.tab);
    html = `<tr class="fx-empty"><td colspan="4">${esc(t ? t.empty : "No fixtures")}</td></tr>`;
  } else {
    html = list.map(fxRow).join("");
  }
  tb.innerHTML = html;
  if (animate && !REDUCE && tb.animate) {
    tb.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
  }
}

function fxRender(animate) {
  fxRenderTabs();
  fxRenderRows(animate);
}

function fxSetTab(id, userAction) {
  if (!FX_TABS.some(t => t.id === id)) return;
  FX.tab = id;
  FX.tabChosen = true;
  if (userAction) store.set(FX_TAB_KEY, id);
  const c = $("fixture") && $("fixture").parentElement;
  if (c) c.scrollTop = 0;
  fxRender(true);
}

/* প্রথমবার: সেভ করা tab-এ ম্যাচ থাকলে সেটা, নইলে Live → Upcoming → Finished-এর প্রথম ফাঁকা-না-থাকা */
function fxPickInitialTab() {
  if (FX.tabChosen) return;
  const c = fxCounts();
  const saved = store.get(FX_TAB_KEY);
  let pick = null;
  if (saved && c[saved] > 0) pick = saved;
  if (!pick) pick = ["live", "upcoming", "finished"].find(id => c[id] > 0) || saved || "live";
  FX.tab = pick;
  FX.tabChosen = true;
}

function fxMarkSelected() {
  const tb = $("fixture");
  if (!tb) return;
  tb.querySelectorAll("tr.selected").forEach(r => r.classList.remove("selected"));
  if (S.selectedEntityId) {
    const tr = tb.querySelector(`tr[data-key="${CSS.escape(S.selectedEntityId)}"]`);
    if (tr) tr.classList.add("selected");
  }
}

function fxMarkActive() {
  const tb = $("fixture");
  if (!tb) return;
  tb.querySelectorAll("tr.active-row").forEach(r => r.classList.remove("active-row"));
  if (S.activeEntityId) {
    const tr = tb.querySelector(`tr[data-key="${CSS.escape(String(S.activeEntityId))}"]`);
    if (tr) tr.classList.add("active-row");
  }
}

/* লাইভ ইভেন্ট এলে ফিক্সচার লোকালি Live ট্যাবে চলে আসে (REST পোল ছাড়াই) */
function fxMarkLive(mid) {
  const f = FX.map.get(String(mid));
  if (!f || f.cls === "live") return;
  f.status = "Live";
  f.cls = "live";
  fxRender(false);
}

function fxSelect(key) {
  const f = FX.map.get(key);
  if (!f) return;
  S.selectedEntityId = f.match_id;
  S.selectedFormat = f.format || "";
  S.selectedFixture = { title: f.title || "", format: f.format || "", status: f.status || "" };
  val("entityKey", f.match_id);
  val("type", f.format || "");
  fxMarkSelected();
  log(`# Fixture selected: ${f.title} (entity=${f.match_id}, format=${f.format})`);

  // optimistic — server snapshot আসার আগেই ভিউপোর্টে ম্যাচের নাম বসে যায়
  S.currentOver = null;
  S.overDots = [];
  put({
    teams: f.title || "-- vs --",
    status: "Preview • waiting for data...",
    score: "0 - 0",
    overTxt: "0.0 OVER",
    overNo: "-- OVER",
    dots: true,
  });
  setBall("idle", "-");

  // শুধু ভিউপোর্টে দেখানোর জন্য — এতে কোনো বেট হয় না
  postJson("/api/preview", { entity_match_id: f.match_id });
}

function fxFocusActive() {
  const key = String(S.activeEntityId || S.selectedEntityId || "");
  const f = key && FX.map.get(key);
  if (!f) return log("# No active/selected fixture", true);
  if (FX.tab !== f.cls) fxSetTab(f.cls, true);
  const tr = $("fixture") && $("fixture").querySelector(`tr[data-key="${CSS.escape(key)}"]`);
  if (tr) tr.scrollIntoView({ block: "nearest", behavior: REDUCE ? "auto" : "smooth" });
}

function fxMeta(text) {
  const m = $("fxMeta");
  if (m && m.textContent !== text) m.textContent = text;
}

function fxLoadCache() {
  const raw = store.get(FX_CACHE_KEY);
  if (!raw) return false;
  try {
    const c = JSON.parse(raw);
    if (!c || !Array.isArray(c.fixtures) || !c.fixtures.length) return false;
    fxIngest(c.fixtures);
    fxPickInitialTab();
    fxRender(false);
    fxMeta(`cached ${new Date(c.ts).toLocaleTimeString()}`);
    return true;
  } catch { return false; }
}

async function loadFixtures() {
  if (FX.inflight) return;
  FX.inflight = true;
  const btn = $("refreshFixtures");
  if (btn) btn.classList.add("spin");
  const hadData = FX.map.size > 0;
  if (!hadData) {
    const tb = $("fixture");
    if (tb) tb.innerHTML = `<tr class="fx-empty"><td colspan="4">Loading fixtures...</td></tr>`;
    FX.sig = "";
  } else {
    fxMeta("updating…");
  }

  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(`${API_BASE}/api/fixtures`, { signal: ctl.signal });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `HTTP ${res.status}`);
    const data = await res.json();
    const list = data.fixtures || [];
    fxIngest(list);
    fxPickInitialTab();
    fxRender(!hadData);
    const ts = Date.now();
    store.set(FX_CACHE_KEY, JSON.stringify({ ts, fixtures: list }));
    fxMeta(`updated ${new Date(ts).toLocaleTimeString()}`);
  } catch (e) {
    const msg = e.name === "AbortError" ? "timeout" : e.message;
    if (!FX.map.size) {
      const tb = $("fixture");
      if (tb) tb.innerHTML = `<tr class="fx-empty fx-err"><td colspan="4">Failed: ${esc(msg)}</td></tr>`;
      FX.sig = "";
    } else {
      fxMeta("offline • showing cached");
    }
    log(`# Fixture load failed: ${msg}`, true);
  } finally {
    clearTimeout(to);
    FX.inflight = false;
    if (btn) btn.classList.remove("spin");
  }
}

/* ============================================================
   DOM ready
   ============================================================ */
window.addEventListener("DOMContentLoaded", () => {
  fxBuildUi();
  fxLoadCache();          // আগের ফিক্সচার সাথে সাথে দেখায়, তারপর fresh আনে
  startLiveListener();
  loadFixtures();
  updateClickBar(0);
  updateOddsBar(0);
  S.lags = [];
  setLock(false);

  async function launchMain() {
    const url = ($("site").value || "").trim();
    if (!url) return log("# Website URL required", true);
    log(`# Launching main browser: ${url}`);
    const res = await postJson("/api/launch", { website_url: url });
    if (res?.status === "success") {
      log(`# ✅ ${res.message || "Browser opened"}`);
    } else {
      log(`# ❌ ${res?.message || "Launch failed"}`, true);
    }
  }
  on("submitSiteBtn", "click", launchMain);
  on("bLaunch", "click", launchMain);
  on("bAuto", "click", launchMain);

  on("bStop", "click", async () => {
    log("# Stop requested — disarming all workers…");
    await postJson("/api/stop-all", {});
    location.reload();
  });

  // Kill-switch: ON করলে কোনো বেট যাবে না; আবার চাপলে Resume (Mulling আবার চালু করতে হবে)
  async function toggleKill() {
    const res = await postJson(S.guardKilled ? "/api/guard/resume" : "/api/guard/kill", {});
    if (res?.status === "success") {
      log(`# ${res.message}`, !S.guardKilled);
    } else {
      log(`# ❌ ${res?.message || "Kill-switch request failed"}`, true);
    }
  }
  on("bKill", "click", toggleKill);
  on("bRestart", "click", toggleKill);

  on("bAdmin", "click", async () => {
    try {
      const r = await fetch(`${API_BASE}/api/status`);
      const s = await r.json();
      log(`# Status: main=${s.main_alive} locked=${s.locked_melbet_id || "-"} entity=${s.active_entity_match_id || "-"} armed=[${(s.armed_workers || []).join(",")}] kill=${s.kill_switch} push=${s.entity_push?.status} cache=${s.odds_cache_ready}`);
    } catch (e) {
      log(`# Status failed: ${e.message}`, true);
    }
  });

  on("activeBtn", "click", fxFocusActive);

  // Match URL পেস্ট করলে তা থেকে Melbet match key বের করে ফিল্ডে বসায় (Lock করার আগে পর্যন্ত)
  let parseTimer = null;
  on("matchUrl", "input", () => {
    clearTimeout(parseTimer);
    parseTimer = setTimeout(async () => {
      if (S.isLocked) return;
      const url = ($("matchUrl").value || "").trim();
      if (!url) return;
      const res = await postJson("/api/parse-match-url", { url });
      if (res?.status === "success") {
        val("matchKey", res.match_id);
        log(`# Match URL থেকে ম্যাচ আইডি: ${res.match_id}`);
      }
    }, 400);
  });

  on("lockBtn", "click", async () => {
    if (!S.isLocked) {
      const mid = ($("matchKey").value || "").trim();
      if (!mid) return log("# Open a match in browser first — no match ID detected", true);
      const res = await postJson("/api/lock", { match_id: mid });
      if (res?.status === "success") {
        S.lockedMelbetId = res.match_id;
        setLock(true);
        log(`# 🔒 Locked: ${res.match_id}`);
      } else {
        log(`# ❌ ${res?.message || "Lock failed"}`, true);
      }
    } else {
      const res = await postJson("/api/unlock", {});
      if (res?.status === "success") {
        setLock(false);
        S.activeEntityId = null;
        syncActive();
        log("# Match unlocked");
      }
    }
  });

  // server-এ আলাদা "reset verify/lock" নেই — unlock দুটোই রিসেট করে
  async function resetViaUnlock(what) {
    const res = await postJson("/api/unlock", {});
    if (res?.status === "success") {
      setLock(false);
      S.activeEntityId = null;
      syncActive();
      log(`# ${what} reset → unlocked`);
    } else {
      log(`# ❌ ${what} reset failed`, true);
    }
  }
  on("resetLockBtn", "click", () => resetViaUnlock("Lock"));
  on("resetVerifyBtn", "click", () => resetViaUnlock("Verify"));

  on("verifyBtn", "click", async () => {
    if (S.isVerified) return;
    const url = ($("matchUrl").value || "").trim();
    if (!url) return log("# Match URL required", true);
    if (!S.isLocked) return log("# Lock a match first", true);
    if (!S.selectedEntityId) return log("# Select a fixture first", true);
    if (!S.selectedFormat) return log("# Match format missing", true);
    const mid = ($("matchKey").value || "").trim();
    if (!mid) return log("# Melbet match ID missing", true);

    log("# Verifying match URL…");
    const res = await postJson("/api/verify-match-url", {
      url,
      match_id: mid,
      entity_match_id: S.selectedEntityId,
      format: S.selectedFormat,
      title: S.selectedFixture?.title || "",
    });
    if (res?.status === "success") {
      S.activeEntityId = res.entity_match_id || S.selectedEntityId;
      setVerified(true);
      log(`# ✅ Verified → melbet=${res.match_id} entity=${res.entity_match_id}`);
    } else {
      log(`# ❌ ${res?.message || "Verify failed"}`, true);
    }
  });

  /* Proxy / Stake — server-এ এগুলোর endpoint নেই (stake আসে .env-এর BET_STAKE থেকে) */
  const markPreset = () => {
    const v = ($("stakeInput").value || "").trim();
    document.querySelectorAll(".stake-preset").forEach(b => b.classList.toggle("active", b.dataset.stake === v));
  };
  document.querySelectorAll(".stake-preset").forEach(b => {
    b.addEventListener("click", () => { val("stakeInput", b.dataset.stake); markPreset(); });
  });
  on("stakeInput", "input", markPreset);
  on("applyStakeBtn", "click", () => log("# Stake এখন server-এর .env (BET_STAKE) থেকে আসে — এখানকার মান bet-এ কাজ করবে না", true));
  on("resetStakeBtn", "click", () => { val("stakeInput", ""); markPreset(); });
  on("applyProxyBtn", "click", () => log("# Proxy: server-এ এখনো proxy endpoint নেই — প্রয়োগ হয়নি", true));
  on("resetProxyBtn", "click", () => val("proxyInput", ""));

  document.querySelectorAll("input.radio-look[data-kind]").forEach(cb => {
    cb.addEventListener("change", async () => {
      const kind = cb.dataset.kind;
      const target = $(cb.dataset.target);
      if (!cb.checked) {
        if (target) target.hidden = true;
        return;
      }

      document.querySelectorAll("input.radio-look[data-kind]").forEach(o => {
        if (o !== cb) {
          o.checked = false;
          const t = $(o.dataset.target);
          if (t) t.hidden = true;
        }
      });

      if (kind === "batsman" || kind === "wicket") {
        if (!S.workerLaunched[kind]) {
          const url = ($("site").value || "").trim();
          if (!url) { cb.checked = false; return log("# Website URL required", true); }
          log(`# Launching ${kind} browser (separate profile)…`);
          const res = await postJson(`/api/launch-worker/${kind}`, { website_url: url });
          if (res?.status === "success") {
            S.workerLaunched[kind] = true;
            log(`# ✅ ${kind} browser opened — login + open verified match URL manually`);
            if (target) target.hidden = false;
          } else {
            cb.checked = false;
            log(`# ❌ ${kind} launch failed: ${res?.message}`, true);
          }
        } else if (target) {
          target.hidden = false;
        }
      } else if (target) {
        target.hidden = false;
      }
    });
  });

  document.querySelectorAll(".mulling-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const kind = btn.dataset.kind;
      const wanted = !S.mulling[kind];
      if (wanted) {
        if (S.guardKilled) return log("# Kill-switch ON — আগে Resume করুন", true);
        if (!S.isVerified) return log("# Verify a match first", true);
        if (!S.activeEntityId) return log("# No active entity match", true);
        if ((kind === "batsman" || kind === "wicket") && !S.workerLaunched[kind])
          return log(`# Open ${kind} browser first (click checkbox)`, true);
      }
      log(`# ${kind} mulling → ${wanted ? "ON" : "OFF"}…`);
      const res = await postJson(`/api/mulling/${kind}`, { enabled: wanted });
      if (res?.status === "success") {
        setMulling(kind, wanted);
        log(`# ✅ ${res.message}`);
      } else {
        log(`# ❌ ${res?.message || "Mulling failed"}`, true);
      }
    });
  });

  document.querySelectorAll(".btns .stop").forEach(btn => {
    btn.addEventListener("click", async () => {
      const kind = btn.dataset.kind;
      if (!kind || !S.mulling[kind]) return;
      const res = await postJson(`/api/mulling/${kind}`, { enabled: false });
      if (res?.status === "success") {
        setMulling(kind, false);
        log(`# ${kind} mulling stopped`);
      }
    });
  });
});
