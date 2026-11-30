'use strict';

/* ============================================================
   CONFIG
   ============================================================ */
const SERVED = location.protocol === "http:" || location.protocol === "https:";
const _urlParams = new URLSearchParams(location.search || "");
const WS_TOKEN = _urlParams.get("token") || "";
const OVERS_OVERRIDE = Number(_urlParams.get("overs")) || 0;

const API_BASE = SERVED ? location.origin : "http://127.0.0.1:5000";
const WS_URL = (SERVED
  ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws"
  : "ws://127.0.0.1:5000/ws") + (WS_TOKEN ? `?token=${encodeURIComponent(WS_TOKEN)}` : "");

const TELEGRAM_ID = "@abc_trc123";
const MAX_LOG = 300;
const MAX_MS = 1000;
const RECONNECT_MS = 3000;
const RECONNECT_JITTER = 0.6;
const FALLBACK_QUIET_MS = 8000;
const FIXTURE_POLL_MS = 15000;
const BASELINE_RETRY_MS = 3000;
const BASELINE_MAX_TRIES = 5;
const WICKET_HOLD_MS = 700;
const FETCH_TIMEOUT_MS = 10000;
const PING_INTERVAL_MS = 30000;
const MAX_CACHED_MATCHES = 100;
const OVER_DONE_DELAY_MS = 2000;

/* AUTH */
const AUTH_ENABLED = true;
const AUTH_KEY = "sp-engine-auth";
const AUTH_USER = "admin";
const AUTH_PASS = "admin"; // ⚠️ পরিবর্তন করুন

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
}[c]));

const EL = {
  score: $("score"), overTxt: $("overTxt"), team: $("team"),
  status: $("status"), ball: $("ball"),
  overNo: $("overNo"), overDots: $("overDots"),
  lgR: $("lgR"), lgB: $("lgB"),
  fixture: $("fixture"), terminal: $("terminal"),
  barClick: $("barClick"), barClickTxt: $("barClickTxt"),
  barOdds: $("barOdds"), barOddsTxt: $("barOddsTxt"),
};

const S = {
  started: false, ws: null, ping: null, reconnect: null, reconnectDelay: RECONNECT_MS,
  label: "", matchKey: "", active: false, auto: false, idle: true,
  fmt: "", cur: null, isFreeHitNext: false, oversOverride: OVERS_OVERRIDE,
  pendingKey: "", pendingLabel: "", pendingFmt: "",
  detectedMelbetId: null, selectedEntityId: null, selectedFormat: null, selectedFixture: null,
  activeEntityId: null, lockedMelbetId: null,
  isLocked: false, isVerified: false, guardKilled: false,
  mulling: { delivery: false, batsman: false, wicket: false },
  workerLaunched: { delivery: false, batsman: false, wicket: false },
};

let _evSeq = 0;
let _baselineTimer = null;
let _baselineAbort = null;
let _refreshTimer = null;
const _dec = new TextDecoder();

/* ============================================================
   LOG
   ============================================================ */
function log(msg, err) {
  const t = EL.terminal;
  if (!t) return;
  const li = document.createElement("li");
  const time = new Date().toLocaleTimeString();
  if (err) { li.className = "err"; li.textContent = `[${time}] ${msg}`; }
  else li.innerHTML = `[${time}] ${msg}`;
  const atBottom = t.scrollTop + t.clientHeight >= t.scrollHeight - 20;
  t.appendChild(li);
  while (t.children.length > MAX_LOG) t.firstChild.remove();
  if (atBottom) t.scrollTop = t.scrollHeight;
}
function matchLabel() { return S.label || "match"; }

function setErr(id, msg) {
  const el = $(id);
  if (!el) return;
  if (msg) { el.textContent = msg; el.hidden = false; }
  else { el.hidden = true; el.textContent = ""; }
}

function setPill(name, state, label) {
  const el = $(`pill${name}`);
  if (!el) return;
  el.className = `pill pill-${state}`;
  el.textContent = label;
}

async function withBusy(btn, fn) {
  if (!btn || btn.dataset.busy === "1") return;
  btn.dataset.busy = "1";
  const prev = btn.disabled;
  btn.disabled = true;
  try { return await fn(); }
  finally { btn.dataset.busy = ""; btn.disabled = prev; }
}

function confirmDialog(title, msg, danger = true) {
  return new Promise(resolve => {
    const modal = $("modal");
    if (!modal) return resolve(true);
    $("modalTitle").textContent = title;
    $("modalMsg").textContent = msg;
    const ok = $("modalOk"), cancel = $("modalCancel");
    ok.className = danger ? "btn-danger" : "btn-primary";
    ok.textContent = danger ? "Confirm" : "OK";
    modal.hidden = false;
    const finish = v => {
      modal.hidden = true;
      ok.removeEventListener("click", onOk);
      cancel.removeEventListener("click", onNo);
      resolve(v);
    };
    const onOk = () => finish(true);
    const onNo = () => finish(false);
    ok.addEventListener("click", onOk);
    cancel.addEventListener("click", onNo);
  });
}

/* ============================================================
   FETCH
   ============================================================ */
async function _fetchJson(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...(opts || {}), signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}
async function postApi(path, body) {
  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}), signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return performance.now() - t0;
  } finally { clearTimeout(timer); }
}
async function postJson(path, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}), signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/* ============================================================
   BARS
   ============================================================ */
const BAR_MIN = 100, BAR_MAX = 5000;
function setBar(id, ms) {
  const el = id === "barClick" ? EL.barClick : EL.barOdds;
  const t  = id === "barClick" ? EL.barClickTxt : EL.barOddsTxt;
  if (!el) return;
  const out = ms > BAR_MAX;
  const h = 20 + (Math.min(BAR_MAX, Math.max(BAR_MIN, ms)) - BAR_MIN) / (BAR_MAX - BAR_MIN) * 20;
  el.style.height = h + "px";
  if (t) {
    t.textContent = out ? "OUT TO LIMIT" : Math.round(ms) + "ms";
    t.style.color = out ? "var(--red)" : "";
  }
}

/* ============================================================
   LATENCY PIE
   ============================================================ */
const GREY = "#555";
let chart = null;
function setPie(vals, cols) {
  if (!chart) return;
  try {
    chart.data.datasets[0].data = vals;
    chart.data.datasets[0].backgroundColor = cols;
    chart.update("none");
  } catch (e) {}
}
let _pieData = { r: 0, b: 0, dirty: false };
let _pieRaf = 0;
function pieOff() {
  _pieData = { r: 0, b: 0, dirty: false };
  if (_pieRaf) { cancelAnimationFrame(_pieRaf); _pieRaf = 0; }
  setPie([1, 1], [GREY, GREY]);
  if (EL.lgR) EL.lgR.textContent = "0ms";
  if (EL.lgB) EL.lgB.textContent = "0ms";
}
function _pieRenderNow() {
  _pieRaf = 0;
  if (!_pieData.dirty || !chart) return;
  if (document.visibilityState !== "visible") return;
  _pieData.dirty = false;
  const r = Math.min(Math.max(0, _pieData.r), MAX_MS) || 1;
  const b = Math.min(Math.max(0, _pieData.b), MAX_MS) || 1;
  setPie([r, b], ["#ff2a2a", "#17f0e0"]);
}
function _pieScheduleRaf() { if (!_pieRaf) _pieRaf = requestAnimationFrame(_pieRenderNow); }
function pieOnFast(r, b) {
  _pieData.r = Math.max(0, r);
  _pieData.b = Math.max(0, b);
  _pieData.dirty = true;
  if (EL.lgR) EL.lgR.textContent = Math.round(_pieData.r) + "ms";
  if (EL.lgB) EL.lgB.textContent = Math.round(_pieData.b) + "ms";
  _pieScheduleRaf();
}

/* ============================================================
   RINGS
   ============================================================ */
const RINGS = [
  {key:"0.5 over",      label:"0.5 OVER",   color:"#e5102a", n:5, hl:"background:#bdbdf0;color:#000"},
  {key:"0.5 under",     label:"0.5 UNDER",  color:"#bdbdf0", n:3, hl:"background:#ff2a2a"},
  {key:"wicket in fall",label:"WICKET",     color:"#e5102a", n:3, hl:"background:#ff2a2a"},
  {key:"2 run over",    label:"2/3 OVER",   color:"#e0962c", n:5, hl:"background:#17f0e0;color:#000"},
  {key:"4 run over",    label:"4/6 OVER",   color:"#e020e0", n:3, hl:"background:#16f055;color:#000"},
  {key:"batsman under", label:"BATSMAN",    color:"#1ee0f5", n:3, hl:"background:#2a2af0"},
];
const RING_STATE = {};
function initRings() {
  const c = $("rings");
  if (!c) return;
  c.innerHTML = "";
  RINGS.forEach(r => {
    RING_STATE[r.key] = r.n;
    const b = document.createElement("button");
    b.type = "button"; b.className = "ring";
    b.dataset.key = r.key; b.dataset.color = r.color;
    b.innerHTML = `${r.label}<svg viewBox="0 0 110 110"><circle cx="55" cy="55" r="38" fill="none" stroke="${r.color}" stroke-width="16" stroke-dasharray="190 50" transform="rotate(-30 55 55)"/><text x="55" y="65" text-anchor="middle">${r.n}</text></svg>`;
    b.onclick = () => clickRingAction(r);
    c.appendChild(b);
  });
}
function bumpRingByKey(key) {
  if (RING_STATE[key] == null) return;
  RING_STATE[key]++;
  const ring = document.querySelector(`.ring[data-key="${key}"]`);
  if (!ring) return;
  const txt = ring.querySelector("text");
  if (txt) txt.textContent = RING_STATE[key];
  const color = ring.dataset.color || "#fff";
  ring.style.boxShadow = `0 0 14px ${color}88`;
  setTimeout(() => { ring.style.boxShadow = ""; }, 350);
}
function bumpRingLegacy(betType) {
  const norm = String(betType || "").toLowerCase().trim();
  const map = {
    "0.5 over": "0.5 over", "0.5 under": "0.5 under",
    "wicket": "wicket in fall", "wicket in fall": "wicket in fall",
    "2/3 over": "2 run over", "2 run over": "2 run over",
    "4/6 over": "4 run over", "4 run over": "4 run over",
    "batsman": "batsman under", "batsman under": "batsman under",
  };
  bumpRingByKey(map[norm] || norm);
}
async function clickRingAction(r) {
  try {
    const ms = await postApi("/api/click", { action: r.key, telegram: TELEGRAM_ID, match: matchLabel() });
    setBar("barClick", ms);
    log(`clicked on <span class="hl" style="${r.hl}">${esc(r.key)}</span> on ${esc(matchLabel())}`);
  } catch (e) {
    log(`# ERROR click "${esc(r.key)}" failed: ${esc(e.message)}`, true);
  }
}

/* ============================================================
   BALL DISPLAY
   ============================================================ */
function paintBall(info) {
  const el = EL.ball;
  if (!el) return;
  const k = info.idle ? "idle" : `${info.kind || ""}|${info.text}|${_evSeq}`;
  if (el.dataset.k === k) return;
  if (info.idle && el.dataset.k === "idle") return;
  el.dataset.k = k;
  S.cur = info;
  el.style.animation = "none";
  el.style.background = ""; el.style.color = "";
  if (info.idle) {
    el.className = "ball idle";
    el.innerHTML = `<span>Ball<i>.</i><i>.</i><i>.</i><i>.</i></span>`;
  } else {
    el.className = `ball ${info.kind || "raw"}`;
    el.innerHTML = `<span>${esc(info.text)}</span>`;
  }
  void el.offsetHeight;
  el.style.animation = "";
}

/* ============================================================
   EVENT CLASSIFY
   ============================================================ */
const DISMISS_RE = /^(bowled|lbw|caught|c ?& ?b|caught behind|caught and bowled|run ?out|stumped?|hit ?wicket|retired|handled|obstruct|timed ?out|hit the ball twice)/i;
const CHECK_RE = /\b(check|checking|review|third[\s_-]?umpire|tv[\s_-]?umpire|refer|soft[\s_-]?signal)\b/i;

function wicketLabel(t) {
  const s = t ? String(t).replace(/[_-]+/g, " ").trim().toUpperCase() : "";
  if (s === "RUNOUT") return "RUN OUT";
  if (s === "HITWICKET") return "HIT WICKET";
  if (s === "C & B" || s === "C AND B") return "CAUGHT & BOWLED";
  return s;
}
function classifyEvent(ev) {
  const low = ev.toLowerCase().trim();
  if (/^ball\b/i.test(low) && /\b(chalu|start|chalo|shuru|shuro)\b/i.test(low)) return { idle: true };
  const isCheck = CHECK_RE.test(low);
  if (/^confirm(ing)?\b|^checking\b/i.test(low)) return { text: "Confirming", kind: "raw", isCheck: true };
  if (/^no[\s_-]?ball|^nb\b/.test(low)) return { text: "NB", kind: isCheck ? "noball-check" : "noball", isCheck };
  if (DISMISS_RE.test(low) || /^(wicket|out|w)[.!]*$/.test(low))
    return { text: "W", kind: isCheck ? "wicket-check" : "wicket", sub: isCheck ? "" : wicketLabel(ev), isCheck };
  if (/^four/.test(low) || /^4(?:\s+(?:runs?))?[.!]*$/.test(low)) return { text: "4", kind: "four" };
  if (/^six/.test(low)  || /^6(?:\s+(?:runs?))?[.!]*$/.test(low)) return { text: "6", kind: "six" };
  if (/^(dot|0)( ball)?[.!]*$/.test(low)) return { text: "0", kind: "dot" };
  if (/^wide/.test(low)) return { text: "WD", kind: isCheck ? "wide-check" : "wide", isCheck };
  if (/^leg[\s_-]?bye/i.test(low)) return { text: "legbye", kind: "raw" };
  if (/^bye/i.test(low)) return { text: "bye", kind: "raw" };
  const num = /^(\d+)(?:\s+(?:runs?))?[.!]*$/.exec(low);
  if (num) return { text: num[1], kind: "raw" };
  return { text: ev, kind: "raw" };
}
function resultFromEvent(low, ev) {
  if (/^(dot|0)( ball)?[.!]*$/.test(low)) return { legal: true, info: { text: "0", kind: "dot" } };
  const num = /^(\d+)(?:\s+(?:runs?))?[.!]*$/.exec(low);
  if (num) {
    const n = Number(num[1]);
    if (n === 4) return { legal: true, info: { text: "4", kind: "four" } };
    if (n === 6) return { legal: true, info: { text: "6", kind: "six" } };
    return { legal: true, info: { text: String(n), kind: "run" } };
  }
  if (/^four/.test(low)) return { legal: true, info: { text: "4", kind: "four" } };
  if (/^six/.test(low))  return { legal: true, info: { text: "6", kind: "six" } };
  if (/^(wicket|out|w)[.!]*$/.test(low)) return { legal: true, info: { text: "W", kind: "wicket" } };
  if (DISMISS_RE.test(low)) return { legal: true, info: { text: "W", kind: "wicket" } };
  if (/^wide/.test(low)) return { legal: false, info: { text: "WD", kind: "wide" } };
  if (/^no[\s_-]?ball|^nb\b/.test(low)) return { legal: false, info: { text: "NB", kind: "noball" } };
  if (/^leg[\s_-]?bye/i.test(low)) {
    const mm = /(\d+)/.exec(ev); const cnt = mm ? mm[1] : "1";
    return { legal: true, info: { text: "legbye", kind: "raw", chipText: `${cnt}LB` } };
  }
  if (/^bye/i.test(low)) {
    const mm = /(\d+)/.exec(ev); const cnt = mm ? mm[1] : "1";
    return { legal: true, info: { text: "bye", kind: "raw", chipText: `${cnt}B` } };
  }
  return null;
}

/* ============================================================
   OVER DOTS
   ============================================================ */
function dotEntry(info, legal) {
  let t = info.chipText || info.text, c = "r";
  switch (info.kind) {
    case "wicket": t = info.chipText || "W"; c = "w"; break;
    case "six":    t = "6"; c = "s"; break;
    case "four":   t = "4"; c = "f"; break;
    case "noball": t = "NB"; c = "x"; break;
    case "wide":   t = "WD"; c = "x"; break;
    case "dot":    t = "0"; c = "d"; break;
    case "raw": if (String(info.text) === "0") { t = "0"; c = "d"; } break;
  }
  return { t, c, legal };
}
function _stableKey(code) {
  const s = String(code || "").toLowerCase()
    .replace(/check|checking|review|third[\s_-]?umpire|tv[\s_-]?umpire|refer|soft[\s_-]?signal/gi, "")
    .replace(/[^a-z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return s || "x";
}
function makeDotId(ovIdx, ballNo, legal, codeOrKey, xballNo) {
  if (legal) return `p${ovIdx}.${ballNo}`;
  const xb = Number(xballNo);
  if (!isNaN(xb) && xb > 0) return `p${ovIdx}.x${xb}`;
  return `p${ovIdx}.${ballNo}_${_stableKey(codeOrKey).slice(0, 24)}`;
}
function ordinal(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return n + "th";
  return n + (["th", "st", "nd", "rd"][n % 10] || "th");
}
function curOverNo(st) {
  if (st.dotsOver != null) return Number(st.dotsOver) + 1;
  return Math.floor(ovVal(st.ov) / 6) + 1;
}
function renderDots(key) {
  const no = EL.overNo;
  if (no) {
    const t = key && isLiveKey(key) ? `${ordinal(curOverNo(ms(key)))} OVER` : "-- OVER";
    if (no.textContent !== t) no.textContent = t;
  }
  const el = EL.overDots;
  if (!el) return;
  const dots = key && isLiveKey(key) ? ms(key).dots : [];
  const legalCount = dots.filter(x => x.legal).length;
  let h = dots.map(x => `<span class="od ${x.c}">${esc(x.t)}</span>`).join("");
  for (let i = legalCount; i < 6; i++) h += `<span class="od e">&middot;</span>`;
  if (el.dataset.h !== h) { el.dataset.h = h; el.innerHTML = h; }
}

/* ============================================================
   OVERS
   ============================================================ */
function normOv(ov) {
  const [o, b] = String(ov).split(".");
  const oi = parseInt(o, 10) || 0, bi = parseInt(b, 10) || 0;
  return bi >= 6 ? `${oi + 1}.0` : `${oi}.${bi}`;
}
const fmtOvers = ov => normOv(ov);
const ovVal = ov => {
  const [o, b] = String(ov).split(".");
  return (parseInt(o, 10) || 0) * 6 + (parseInt(b, 10) || 0);
};

/* ============================================================
   PER-MATCH STATE
   ============================================================ */
const TEAMS = {}; const STATUS = {}; const START = {}; const MS = {};
function ms(key) {
  return (MS[key] ||= {
    runs: 0, wk: 0, ov: "0.0", bat: null,
    seen: new Set(), has: false, lastBallAt: 0, evAt: 0, objTs: 0, lastCommId: null,
    phase: "cold", cur: null, curOv: null, curBall: null,
    timers: [], overNo: 0, dots: [], dotsOver: null, order: null,
    toss: "", result: "", sum: [], brk: "",
    day: null, session: null, dayLine: "", rawState: "", maxOv: 0,
    _dismissTimer: null, lastOverendId: null, lastOverendNum: 0, inn: null, batName: "",
  });
}
const STATUS_VIEW = {
  started:     ["LIVE",     "var(--green)"],
  not_started: ["UPCOMING", "var(--yellow)"],
  completed:   ["FINISHED", "var(--text-muted)"],
  cancelled:   ["CANCELLED","var(--red)"]
};
const statusView = s => STATUS_VIEW[s] || [String(s || "-").toUpperCase(), "var(--cyan)"];
const isLiveKey = key => !STATUS[key] || STATUS[key] === "started";

function normStatus(s) {
  s = String(s || "").toLowerCase().trim();
  if (["3", "live", "started", "in progress", "inprogress"].includes(s)) return "started";
  if (["2", "completed", "finished", "result"].includes(s)) return "completed";
  if (["4", "cancelled", "canceled", "abandoned", "no result"].includes(s)) return "cancelled";
  return "not_started";
}
function fmtStart(v) {
  const n = Number(v);
  if (!n) return String(v);
  const d = new Date(n > 1e11 ? n : n * 1000);
  return isNaN(d) ? String(v) : d.toLocaleString();
}

/* ============================================================
   BREAKS
   ============================================================ */
const BREAKS = [
  { re: /innings break/, label: "INNINGS BREAK" },
  { re: /lunch/,         label: "LUNCH BREAK" },
  { re: /\btea\b/,       label: "TEA BREAK" },
  { re: /dinner/,        label: "DINNER BREAK" },
  { re: /drink/,         label: "DRINKS BREAK" },
  { re: /stump/,         label: null },
  { re: /time ?out|strategic/, label: "TIME OUT", skipTest: true },
  { re: /\brain\b/,      label: "RAIN DELAY" },
  { re: /bad ?light/,    label: "BAD LIGHT" },
  { re: /delay|interrupt|suspend/, label: "PLAY DELAYED" }
];
const isTest = () => /test|first[\s-]?class/i.test(S.fmt || "");
function breakLabel(txt, st) {
  for (const b of BREAKS) {
    if (!b.re.test(txt)) continue;
    if (b.skipTest && isTest()) continue;
    return b.label ?? (st.day !== null ? `Day ${st.day}: Stumps` : "STUMPS");
  }
  return "";
}
function applyPlayState(m, key) {
  const st = ms(key);
  const dayN = Number(m.day); if (dayN > 0) st.day = dayN;
  const sesN = Number(m.session); if (sesN > 0) st.session = sesN;
  if (st.day !== null) st.dayLine = `Day ${st.day}${st.session === null ? "" : ` · Session ${st.session}`}`;
  const sig = String(m.game || ""); if (!sig) return;
  if (sig !== st.rawState) { st.rawState = sig; log(`# play state: ${esc(sig)}`); }
  const brk = breakLabel(sig.toLowerCase().replace(/[_-]+/g, " "), st);
  st.brk = (brk && Date.now() - st.lastBallAt < 10000) ? "" : brk;
}

/* ============================================================
   DISPLAY
   ============================================================ */
function maxOvers() {
  if (S.oversOverride > 0) return S.oversOverride;
  const mo = S.matchKey ? ms(S.matchKey).maxOv : 0;
  if (mo > 0) return mo;
  if (/T10/i.test(S.fmt)) return 10;
  if (/T20/i.test(S.fmt)) return 20;
  if (/ONE[\s_-]?DAY|ODI/i.test(S.fmt)) return 50;
  return 0;
}
function ballView(key) {
  const st = ms(key);
  if (st.result) return { text: st.result, kind: "msg" };
  if (st.brk) return { text: st.brk, kind: "brk" };
  switch (st.phase) {
    case "wait":    return { idle: true };
    case "freehit": return { text: "FREE HIT", kind: "freehit" };
    case "result":  if (st.cur) return st.cur; break;
    case "over":    return { text: `${ordinal(st.overNo)} OVER COMPLETE`, kind: "overdone" };
    case "inn":     return { text: "INNINGS BREAK", kind: "brk" };
  }
  if (STATUS[key] === "not_started" && !st.has) return { text: "UPCOMING", kind: "msg" };
  if (STATUS[key] === "completed") return { text: "MATCH FINISHED", kind: "msg" };
  if (!st.has && st.toss) return { text: st.toss, kind: "msg" };
  return { text: "--", kind: "msg" };
}
function renderBall(key) {
  if (!S.matchKey || key !== S.matchKey) return;
  paintBall(ballView(key));
  renderDots(key);
}
function setBallIdle() {
  if (!S.matchKey) { paintBall({ text: "--", kind: "msg" }); renderDots(null); return; }
  renderBall(S.matchKey);
}
function clearBallTimers(st) { (st.timers || []).forEach(clearTimeout); st.timers = []; }
function resetBall() {
  const st = S.matchKey ? ms(S.matchKey) : null;
  if (st) {
    clearBallTimers(st);
    if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
    st.phase = "cold"; st.cur = null; st.curOv = null; st.curBall = null;
  }
  setBallIdle();
}
function showStatus(key) {
  if (key !== S.matchKey) return;
  const st = ms(key);
  const el = EL.status;
  if (el) {
    const lines = [];
    if (st.toss && (st.has || STATUS[key] === "not_started")) lines.push(`<div>${esc(st.toss)}</div>`);
    if (STATUS[key] === "not_started" && START[key]) lines.push(`<div class="sub">Starts: ${esc(fmtStart(START[key]))}</div>`);
    if (STATUS[key] === "completed") (st.sum || []).forEach(t => lines.push(`<div class="sub">${esc(t)}</div>`));
    if (isTest() && st.dayLine && !st.result) lines.push(`<div class="sub">${esc(st.dayLine)}</div>`);
    el.innerHTML = lines.join("");
  }
  renderBall(key);
}
function renderLive(key) {
  const st = ms(key);
  const teams = TEAMS[key] || {};
  const aName = teams.a || "Team A";
  const bName = teams.b || "Team B";
  const status = STATUS[key] || "started";
  if (EL.team) {
    const batName = st.batName || (st.bat ? teams[st.bat] : "");
    if (batName && status !== "not_started") EL.team.textContent = batName;
    else if (status === "not_started") EL.team.textContent = `${aName} vs ${bName}`;
    else EL.team.textContent = aName !== "Team A" ? `${aName} vs ${bName}` : "--";
  }
  if (EL.score) {
    if (st.has) EL.score.textContent = `${st.runs}-${st.wk}`;
    else if (status === "not_started") EL.score.textContent = "UPCOMING";
    else if (status === "completed") EL.score.textContent = "FINISHED";
    else EL.score.textContent = "--";
  }
  if (EL.overTxt) {
    if (st.has || st.ov !== "0.0") EL.overTxt.textContent = `${st.ov} OVER`;
    else EL.overTxt.textContent = "-- OVER";
  }
}
function resetViewport() {
  if (EL.score) EL.score.textContent = "0-0";
  if (EL.overTxt) EL.overTxt.textContent = "0.0 OVER";
  if (EL.team) EL.team.textContent = "--";
  if (EL.status) EL.status.innerHTML = "";
}
function blankViewport() {
  if (EL.score) EL.score.textContent = "--";
  if (EL.overTxt) EL.overTxt.textContent = "-- OVER";
  if (EL.team) EL.team.textContent = "--";
  if ($("matchTeams")) $("matchTeams").textContent = "-- vs --";
  if (EL.status) EL.status.textContent = "Click ACTIVE to load";
  if (EL.overNo) EL.overNo.textContent = "-- OVER";
  if (EL.overDots) { EL.overDots.dataset.h = ""; EL.overDots.innerHTML = ""; }
  paintBall({ text: "--", kind: "msg" });
}

/* ============================================================
   FIXTURES
   ============================================================ */
let _warnedEmpty = false;
let _lastFixtureKeys = "";
const PUSHED_MATCHES = {};

function normalizeMatches(result) {
  let arr = [];
  if (result?.data?.matches) arr = result.data.matches;
  else if (result?.matches) arr = result.matches;
  else if (Array.isArray(result)) arr = result;
  else if (result?.data && Array.isArray(result.data)) arr = result.data;
  else if (result?.fixtures) arr = result.fixtures;
  else if (result?.data?.fixtures) arr = result.data.fixtures;

  return arr.map(m => ({
    key: String(m.key || m.id || m.match_id || m.matchId || ""),
    id: m.id || m.key || m.match_id || m.matchId || "",
    title: m.title || m.name || m.teams?.title ||
      ((m.teams?.a?.name || m.team_a || m.home || "Team A") + " vs " +
       (m.teams?.b?.name || m.team_b || m.away || "Team B")),
    format: String(m.format || m.type || m.match_format || m.format_str || "-").toUpperCase(),
    status: normStatus(m.status),
    start_at: m.start_at || m.start || m.startAt || m.timestamp_start || null,
    teams: {
      a: { name: m.teams?.a?.name || m.team_a || m.home || m.teama?.name || "" },
      b: { name: m.teams?.b?.name || m.team_b || m.away || m.teamb?.name || "" }
    }
  }));
}
function scheduleFixtureRefresh() {
  if (_refreshTimer) return;
  _refreshTimer = setTimeout(() => { _refreshTimer = null; loadFixtures(true); }, 500);
}
async function loadFixtures(quiet) {
  const endpoints = ["/api/fixtures", "/api/matches"];
  let result = null, lastErr = null;
  for (const ep of endpoints) {
    try { result = await _fetchJson(`${API_BASE}${ep}`); break; }
    catch (err) { lastErr = err; if (!String(err.message).includes("404")) break; }
  }
  let matches = [];
  if (result) matches = normalizeMatches(result);

  const knownKeys = new Set(matches.map(m => String(m.key || m.id || "")));
  for (const p of Object.values(PUSHED_MATCHES)) {
    const k = String(p.key);
    if (!knownKeys.has(k)) { matches.push(p); knownKeys.add(k); }
  }
  if (matches.length > 0) {
    const keys = matches.map(m => String(m.key || m.id || "")).join(",");
    if (keys !== _lastFixtureKeys) {
      renderMatches(matches);
      _lastFixtureKeys = keys;
      if (!quiet) log(`✅ Loaded ${matches.length} matches into fixtures.`);
    }
    _warnedEmpty = false;
    _evictMatchCaches(matches);
  } else if (!_warnedEmpty) {
    _warnedEmpty = true;
    if (!result) log(`# ❌ No /api/fixtures or /api/matches (last: ${esc(String(lastErr?.message || "unknown"))}).`, true);
    else log("# ⚠️ Backend returned 0 matches.", true);
    if (EL.fixture) EL.fixture.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--red)">No matches yet — waiting for data...</td></tr>';
  }
}
function _evictMatchCaches(matches) {
  const keep = new Set(matches.map(m => String(m.key || m.id || "")));
  keep.add(S.matchKey); keep.add(S.pendingKey);
  [MS, TEAMS, STATUS, START].forEach(store => {
    Object.keys(store).forEach(k => { if (!keep.has(k)) delete store[k]; });
  });
  if (Object.keys(MS).length > MAX_CACHED_MATCHES) {
    Object.keys(MS).forEach(k => { if (k !== S.matchKey && k !== S.pendingKey) delete MS[k]; });
  }
}
function renderMatches(matches) {
  const tbody = EL.fixture;
  if (!tbody) return;
  const order = { started: 0, not_started: 1, completed: 2, cancelled: 3 };
  matches = [...matches].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  const scrollTop = tbody.parentElement ? tbody.parentElement.scrollTop : 0;
  let html = "";
  matches.forEach(m => {
    const matchId = String(m.key || m.id || "N/A");
    TEAMS[matchId] = { a: m.teams?.a?.name, b: m.teams?.b?.name };
    const format = String(m.format || "-").toUpperCase();
    const status = String(m.status || "not_started").toLowerCase();
    STATUS[matchId] = status;
    if (m.start_at) START[matchId] = m.start_at;
    const [stTxt, stCol] = statusView(status);
    const isActive = S.matchKey === matchId || S.pendingKey === matchId;
    const rowStyle = isActive ? "cursor:pointer;background:rgba(23,240,224,.08)" : "cursor:pointer";
    html += `<tr style="${rowStyle}" data-key="${esc(matchId)}" data-title="${esc(m.title)}" data-type="${esc(format)}" data-status="${esc(status)}">
      <td><code>${esc(matchId)}</code></td>
      <td><strong>${esc(m.title)}</strong></td>
      <td>${esc(format)}</td>
      <td><span style="color:${stCol}">${esc(stTxt)}</span></td>
    </tr>`;
  });
  tbody.innerHTML = html;
  if (tbody.parentElement) tbody.parentElement.scrollTop = scrollTop;
  tbody.querySelectorAll("tr").forEach(tr =>
    tr.addEventListener("click", () => selectMatch(tr.dataset.key, tr.dataset.title, tr.dataset.type))
  );
}
function highlightFixtureRow(key) {
  document.querySelectorAll("#fixture tr").forEach(tr => {
    if (tr.dataset.key === key) tr.style.background = "rgba(23,240,224,.08)";
    else if (tr.style.background && tr.style.background.includes("rgba(23,240,224")) tr.style.background = "";
  });
}

/* ============================================================
   MATCH SELECT / ACTIVATE
   ============================================================ */
function selectMatch(key, title, type) {
  S.pendingKey = key;
  S.pendingLabel = title;
  S.pendingFmt = type || "";
  S.selectedEntityId = key;
  S.selectedFormat = type || "";
  S.selectedFixture = { title, format: type, status: STATUS[key] || "" };
  if ($("entityKey")) $("entityKey").value = key;
  if ($("type")) $("type").value = type || "";
  setErr("errEntityKey", "");
  if (S.matchKey === key && S.active) {
    log(`Selected: ${esc(title)} (already active)`); highlightFixtureRow(key); return;
  }
  S.matchKey = ""; S.label = ""; S.fmt = ""; S.active = false;
  setActive(false); sendWatch(); resetBall(); blankViewport();
  log(`Selected: ${esc(title)} — click ACTIVE to load`);
  highlightFixtureRow(key);
}
function activateMatch() {
  if (!S.pendingKey) { log("# Select a match from Fixture first", true); return; }
  if (S.active && S.matchKey === S.pendingKey) { log("# Already active"); return; }
  S.matchKey = S.pendingKey; S.label = S.pendingLabel; S.fmt = S.pendingFmt;
  const st = ms(S.matchKey);
  Object.assign(st, {
    dots: [], dotsOver: null, order: null, objTs: 0, lastCommId: null, evAt: 0,
    has: false, runs: 0, wk: 0, ov: "0.0", bat: null, result: "", toss: "", brk: "", sum: [],
    day: null, session: null, dayLine: "", rawState: "", maxOv: 0, inn: null, batName: "",
    lastOverendId: null, lastOverendNum: 0,
  });
  st.seen.clear();
  if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
  S.isFreeHitNext = false;
  if ($("matchTeams")) $("matchTeams").textContent = S.label;
  resetBall(); startAll(); setActive(true); resetViewport();
  showStatus(S.matchKey); sendWatch(); renderLive(S.matchKey);
  postJson("/api/preview", { entity_match_id: S.matchKey }).catch(() => {});
  fetchBaseline(S.matchKey, 0);
  log(`✅ Activated: ${esc(S.label)}`);
}
function setActive(on) {
  S.active = !!on;
  const b = $("activeBtn");
  if (!b) return;
  b.classList.toggle("on", !!on);
  b.textContent = on ? "ACTIVE MATCH" : "ACTIVE";
}

/* ============================================================
   BASELINE
   ============================================================ */
async function fetchBaseline(key, tries) {
  tries = tries || 0;
  if (!S.matchKey || key !== S.matchKey) return;
  if (_baselineTimer) { clearTimeout(_baselineTimer); _baselineTimer = null; }
  if (_baselineAbort) { _baselineAbort.abort(); _baselineAbort = null; }
  const ctrl = new AbortController();
  _baselineAbort = ctrl;
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}/api/match/${encodeURIComponent(key)}`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) {
      if (tries < BASELINE_MAX_TRIES)
        _baselineTimer = setTimeout(() => fetchBaseline(key, tries + 1), BASELINE_RETRY_MS);
      return;
    }
    const json = await res.json();
    if (!json.data) return;
    if (key === S.matchKey) handleMatch(key, json.data);
  } catch (e) {
    clearTimeout(timer);
    if (e.name === "AbortError") return;
  } finally {
    if (_baselineAbort === ctrl) _baselineAbort = null;
  }
}

/* ============================================================
   EVENT HANDLER
   ============================================================ */
function handleEvent(key, e) {
  if (!S.matchKey || key !== S.matchKey) return;
  const st = ms(key);
  const ev = String(e.ev || "").trim();
  if (!ev) return;
  if (e.innings != null && e.innings !== "") {
    const inn = String(e.innings);
    if (st.inn != null && st.inn !== inn) newInnings(st);
    st.inn = inn;
  }
  const info = classifyEvent(ev);
  if (info.idle) {
    if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
    st.phase = "wait"; st.cur = null; st.curOv = null; st.curBall = null; st.brk = "";
    renderBall(key); return;
  }
  if (info.isCheck) {
    if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
    _evSeq++; st.lastBallAt = Date.now(); st.evAt = Date.now(); st.brk = "";
    const rawOv = e.over != null ? String(e.over) : "";
    const ballRef = e.ball != null ? e.ball : e.xball;
    const ovIdx = parseInt(rawOv, 10);
    const ballNo = rawOv.includes(".") ? parseInt(rawOv.split(".")[1], 10) : (ballRef != null ? parseInt(ballRef, 10) : NaN);
    st.phase = "result"; st.cur = { text: info.text, kind: info.kind };
    st.curOv = !isNaN(ovIdx) ? ovIdx : null;
    st.curBall = !isNaN(ballNo) ? ballNo : null;
    paintBall(st.cur); return;
  }
  if (info.kind === "wicket") {
    if (st.cur && st.cur.kind === "wicket" && info.sub) {
      if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
      _evSeq++; st.cur = { text: info.sub, kind: "raw" }; renderBall(key); return;
    }
    _evSeq++; st.lastBallAt = Date.now(); st.evAt = Date.now(); st.brk = "";
    const rawOv = e.over != null ? String(e.over) : "";
    const ballRef = e.ball != null ? e.ball : e.xball;
    addWicketToChip(st, rawOv, ballRef, e.code, e.xball);
    st.phase = "result"; st.cur = { text: "W", kind: "wicket" };
    const ovIdx = parseInt(rawOv, 10);
    const ballNo = rawOv.includes(".") ? parseInt(rawOv.split(".")[1], 10) : (ballRef != null ? parseInt(ballRef, 10) : NaN);
    st.curOv = !isNaN(ovIdx) ? ovIdx : null;
    st.curBall = !isNaN(ballNo) ? ballNo : null;
    if (e.batsman_out) log(`# out: <b>${esc(e.batsman_out)}</b>${e.bowler ? ` (b ${esc(e.bowler)})` : ""}`);
    renderBall(key); scheduleOverDone(key, st, st.curOv);
    if (info.sub) {
      if (st._dismissTimer) clearTimeout(st._dismissTimer);
      const sub = info.sub;
      st._dismissTimer = setTimeout(() => {
        st._dismissTimer = null;
        if (st.cur && st.cur.kind === "wicket") { _evSeq++; st.cur = { text: sub, kind: "raw" }; renderBall(key); }
      }, WICKET_HOLD_MS);
    }
    return;
  }
  if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
  _evSeq++; st.lastBallAt = Date.now(); st.evAt = Date.now(); st.brk = "";
  const rawOv = e.over != null ? String(e.over) : "";
  const ballRef = e.ball != null ? e.ball : e.xball;
  const low = ev.toLowerCase();
  const parsed = resultFromEvent(low, ev);
  let ovIdx = parseInt(rawOv, 10);
  let ballNo = rawOv.includes(".") ? parseInt(rawOv.split(".")[1], 10) : (ballRef != null ? parseInt(ballRef, 10) : NaN);
  if (isNaN(ovIdx) && st.dotsOver != null) ovIdx = Number(st.dotsOver);
  if (isNaN(ovIdx) && st.ov) ovIdx = Math.floor(ovVal(st.ov) / 6);
  if (isNaN(ballNo)) {
    const legalCount = st.dots.filter(x => x.legal).length;
    ballNo = legalCount + (parsed && parsed.legal ? 1 : 0);
    if (ballNo < 1) ballNo = 1;
  }
  if (parsed && !isNaN(ovIdx) && !isNaN(ballNo)) {
    if (st.dotsOver == null || ovIdx > st.dotsOver) { st.dots = []; st.dotsOver = ovIdx; }
    if (ovIdx === st.dotsOver) {
      const dotId = makeDotId(ovIdx, ballNo, parsed.legal, e.code || ev, e.xball);
      const existing = st.dots.findIndex(d => d.id === dotId);
      const entry = { id: dotId, ballNo, xball: e.xball, ...dotEntry(parsed.info, parsed.legal) };
      if (existing >= 0 && st.dots[existing].c === "w" && parsed.info.kind !== "wicket") log(`# wicket protected`);
      else insertDot(st, entry);
    }
  }
  st.phase = "result"; st.cur = { text: info.text, kind: info.kind };
  st.curOv = !isNaN(ovIdx) ? ovIdx : null;
  st.curBall = !isNaN(ballNo) ? ballNo : null;
  renderBall(key); scheduleOverDone(key, st, st.curOv);
}
function insertDot(st, entry) {
  const idx = st.dots.findIndex(d => d.id === entry.id);
  if (idx >= 0) { st.dots[idx] = entry; return; }
  if (entry.legal && entry.ballNo != null) {
    for (let i = 0; i < st.dots.length; i++) {
      const d = st.dots[i];
      if (d.legal && d.ballNo != null && d.ballNo > entry.ballNo) { st.dots.splice(i, 0, entry); return; }
    }
  }
  st.dots.push(entry);
}
function addWicketToChip(st, rawOv, rawBall, code, xballNo) {
  let ovIdx = null, ballNo = null;
  if (rawOv != null && String(rawOv).includes(".")) {
    const p = String(rawOv).split(".");
    ovIdx = parseInt(p[0], 10); ballNo = parseInt(p[1], 10);
  } else if (rawBall != null) {
    if (st.dotsOver != null) ovIdx = st.dotsOver;
    else if (rawOv != null && !isNaN(parseInt(rawOv, 10))) ovIdx = parseInt(rawOv, 10);
    ballNo = parseInt(rawBall, 10);
  }
  if (isNaN(ovIdx) || isNaN(ballNo)) return;
  if (st.dotsOver == null || ovIdx > st.dotsOver) { st.dots = []; st.dotsOver = ovIdx; }
  if (ovIdx === st.dotsOver) {
    const dotId = makeDotId(ovIdx, ballNo, true, code || "W", xballNo);
    insertDot(st, { id: dotId, ballNo, xball: xballNo, ...dotEntry({ text: "W", kind: "wicket" }, true) });
  }
}
function scheduleOverDone(key, st, ovIdx) {
  clearBallTimers(st);
  if (ovIdx == null || ovIdx !== st.dotsOver) return;
  if (st.dots.filter(d => d.legal).length < 6) return;
  st.timers.push(setTimeout(() => {
    if (key !== S.matchKey) return;
    if (st.dotsOver !== ovIdx || st.phase !== "result") return;
    st.phase = "over"; st.overNo = ovIdx + 1; renderBall(key);
  }, OVER_DONE_DELAY_MS));
}
function newInnings(st) {
  Object.assign(st, {
    wk: 0, runs: 0, ov: "0.0", has: false, result: "", brk: "",
    dots: [], dotsOver: null, lastCommId: null, curOv: null, curBall: null,
    batName: "", bat: null, lastOverendId: null, lastOverendNum: 0,
  });
  st.seen.clear();
  if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
  S.isFreeHitNext = false;
}

/* ============================================================
   MATCH OBJECT
   ============================================================ */
function applyBat(st, m) {
  if (m.bat_side) st.bat = m.bat_side;
  if (m.bat_team) st.batName = String(m.bat_team);
}
function applySummary(key, m) {
  const st = ms(key);
  const parts = []; let last = null;
  ["a", "b"].forEach(side => {
    const t = m[side]; if (!t || !t.sc) return;
    parts.push(`${t.name || side.toUpperCase()} ${String(t.sc).replace(/^\*/, "")}`);
    const re = /(\d+)\s*\/\s*(\d+)\s*\(\s*([\d.]+)\s*ov/gi;
    let mm, lm = null;
    while ((mm = re.exec(t.sc))) lm = mm;
    if (lm) last = { side, runs: Number(lm[1]), wk: Number(lm[2]), ov: fmtOvers(lm[3]) };
  });
  st.sum = parts;
  if (last && !(m.inn > 0 && m.score)) {
    st.runs = last.runs; st.wk = last.wk; st.ov = last.ov; st.bat = last.side; st.has = true;
  }
}
function handleMatch(key, m) {
  if (!key || (m.id && String(m.id) !== key)) return;
  const st = ms(key);
  if (m.ts && st.objTs && m.ts < st.objTs) return;
  if (m.ts) st.objTs = m.ts;
  if (m.a || m.b) TEAMS[key] = { a: m.a?.name || TEAMS[key]?.a, b: m.b?.name || TEAMS[key]?.b };
  if (m.fmt && !S.fmt) { S.fmt = m.fmt; if ($("type")) $("type").value = m.fmt; }
  if (m.start) START[key] = m.start;
  if (m.status) setMatchStatus(key, normStatus(m.status));
  const mo = Number(m.max) || 0;
  if (mo > 0 && mo !== st.maxOv) { st.maxOv = mo; log(`# overs limit: ${mo}`); }
  if (m.toss) st.toss = String(m.toss);
  if (m.result) {
    if (m.result !== st.result && key === S.matchKey) log(`# result: ${esc(m.result)}`);
    st.result = String(m.result);
  }
  applySummary(key, m); applyPlayState(m, key);
  const inn = Number(m.inn) || 0;
  if (inn > 0 && m.score) {
    if (st.order != null && inn !== st.order) newInnings(st);
    st.order = inn;
    st.runs = m.score.runs; st.wk = m.score.wk; st.ov = fmtOvers(m.score.ov);
    if (m.bat) st.bat = m.bat;
    st.has = true;
  }
  showStatus(key); renderLive(key);
}
function setMatchStatus(key, s) {
  s = String(s || "").toLowerCase();
  if (!STATUS_VIEW[s] || STATUS[key] === s) return;
  STATUS[key] = s;
  const [txt, col] = STATUS_VIEW[s];
  document.querySelectorAll("#fixture tr").forEach(tr => {
    if (tr.dataset.key !== key) return;
    tr.dataset.status = s;
    const sp = tr.querySelector("td:last-child span");
    if (sp) { sp.textContent = txt; sp.style.color = col; }
  });
  if (key === S.matchKey) log(`# status: ${esc(txt)}`);
}

/* ============================================================
   WEBSOCKET
   ============================================================ */
function scheduleReconnect() {
  if (S.ws && S.ws.readyState !== WebSocket.CLOSED) return;
  const delay = S.reconnectDelay || RECONNECT_MS;
  S.reconnectDelay = Math.min((S.reconnectDelay || RECONNECT_MS) * 2, 30000);
  log(`# WS disconnected, retry in ${Math.round(delay)}ms`, "warn");
  setTimeout(() => {
    if (AUTH_ENABLED && !sessionStorage.getItem(AUTH_KEY)) return;
    startLiveListener();
  }, delay);
}
function sendWatch() {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send("watch:" + (S.matchKey || ""));
}
function startLiveListener() {
  if (S.ws) { S.ws.onclose = null; try { S.ws.close(); } catch (e) {} }
  clearInterval(S.ping);
  clearTimeout(S.reconnect);
  S.ws = new WebSocket(WS_URL);
  S.ws.binaryType = "arraybuffer";
  S.ws.onopen = () => {
    S.reconnectDelay = RECONNECT_MS;
    setPill("Ws", "online", "WS");
    log("# WebSocket connected.");
    clearInterval(S.ping);
    S.ping = setInterval(() => {
      if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send("ping");
    }, PING_INTERVAL_MS);
    sendWatch();
  };
  S.ws.onmessage = (event) => {
    const d = event.data;
    if (typeof d === "string") { _handleRawMessage(d); return; }
    if (d instanceof ArrayBuffer) {
      try { _handleRawMessage(_dec.decode(d)); } catch { log("# binary decode error", true); }
      return;
    }
    if (d instanceof Blob) { d.text().then(_handleRawMessage).catch(() => log("# blob decode error", true)); }
  };
  S.ws.onerror = () => log("# WebSocket Error", true);
  S.ws.onclose = () => {
    clearInterval(S.ping);
    setPill("Ws", "offline", "WS");
    setEntityStatus("disconnected");
    log("# WebSocket Disconnected");
    if (S.started) scheduleReconnect();
  };
}
function stopLiveListener() {
  clearInterval(S.ping);
  clearTimeout(S.reconnect);
  if (S.ws) {
    S.ws.onclose = null;
    try { S.ws.close(); } catch (e) {}
    S.ws = null;
    setPill("Ws", "offline", "WS");
    log("# Live Listener Stopped.");
  }
}

/* ============================================================
   MESSAGE ROUTING
   ============================================================ */
function _handleRawMessage(raw) {
  if (raw === "pong") return;
  let m;
  try { m = JSON.parse(raw); } catch { log("# Data parse error", true); return; }
  if (m.t === "reset") { log(`# reset ${esc(String(m.from || ""))} -> ${esc(String(m.to || ""))}`); return; }
  if (m.t) {
    if (S.matchKey && m.id && String(m.id) !== S.matchKey) return;
    let delay = 10;
    if (m._server_ts) delay = Math.max(1, Math.round(Date.now() - m._server_ts));
    updateViewport(m);
    setBar("barOdds", delay);
    if (typeof m._lag_ms === "number") pieOnFast(m._lag_ms, delay);
    return;
  }
  if (m.type) { handleLegacyMessage(m); return; }
}
function updateViewport(m) {
  if (!S.matchKey) return;
  if (m.id && String(m.id) !== S.matchKey) return;
  if (m.t === "ev") handleEvent(S.matchKey, m);
  else if (m.t === "match") handleMatch(S.matchKey, m);
}

/* ============================================================
   LEGACY MESSAGES
   ============================================================ */
const SCOPED_TYPES = new Set(["entity_ball_event", "match_update", "entity_snapshot", "entity_match_info", "match_info"]);

function handleLegacyMessage(m) {
  if (SCOPED_TYPES.has(m.type) && m.type !== "match_info") {
    const id = String(m.entity_match_id || "");
    if (!S.matchKey) return;
    if (id && id !== S.matchKey) return;
  }
  switch (m.type) {
    case "match_info": {
      const payload = m.response || m.data || m;
      const hasInfo = !!(payload.match_info && Object.keys(payload.match_info).length);
      const info = hasInfo ? payload.match_info : {};
      const live = payload.live || m.live;
      const matchId = String(payload.match_id || info.match_id || m.match_id || "");
      if (matchId && hasInfo) {
        const statMap = { 1: "not_started", 2: "completed", 3: "started" };
        const stStr = String(info.status_str || "").toLowerCase();
        const status = statMap[info.status] || (stStr.includes("live") ? "started" : "not_started");
        TEAMS[matchId] = { a: info.teama?.name || TEAMS[matchId]?.a, b: info.teamb?.name || TEAMS[matchId]?.b };
        STATUS[matchId] = status;
        if (info.timestamp_start) START[matchId] = info.timestamp_start;
        PUSHED_MATCHES[matchId] = {
          key: matchId, id: matchId,
          title: info.title || `${info.teama?.name || ""} vs ${info.teamb?.name || ""}`,
          format: (info.format_str || "").toUpperCase(),
          status, start_at: info.timestamp_start,
          teams: { a: { name: info.teama?.name || "" }, b: { name: info.teamb?.name || "" } },
        };
        const inTable = document.querySelector(`#fixture tr[data-key="${matchId}"]`);
        if (!inTable) scheduleFixtureRefresh();
      }
      if (matchId && S.matchKey === matchId) {
        const st = ms(matchId);
        if (live?.live_score) {
          st.runs = Number(live.live_score.runs) || 0;
          st.wk = Number(live.live_score.wickets) || 0;
          st.ov = String(live.live_score.overs ?? st.ov);
          st.has = true;
          if (live.batting_team_id && info.teama?.team_id != null)
            st.bat = String(info.teama.team_id) === String(live.batting_team_id) ? "a" : "b";
        }
        applyBat(st, m);
        if (info?.result) st.result = String(info.result);
        _handleOverend(st, live, matchId);
        showStatus(matchId); renderLive(matchId);
      }
      break;
    }
    case "entity_ball_event": {
      if (!S.matchKey) break;
      if (m.entity_match_id && String(m.entity_match_id) !== S.matchKey) break;
      const ev = String(m.event || "").trim();
      if (!ev) break;
      let on = m.over_number, bn = m.ball_number;
      const rm = /^(\d+)\.(\d+)$/.exec(String(m.raw_over ?? ""));
      if (rm && Number(rm[2]) > 0 && Number(rm[2]) <= 6) { on = Number(rm[1]); bn = Number(rm[2]); }
      const over = (on != null && bn != null) ? `${on}.${bn}` : null;
      const st = ms(S.matchKey);
      applyBat(st, m);
      handleEvent(S.matchKey, {
        ev, over, ball: bn, xball: m.xball, innings: m.innings, code: m.code,
        batsman_out: m.batsman_out, bowler: m.bowler, striker: m.striker,
      });
      if (m.score) {
        const sm = /(\d+)\s*[-/]\s*(\d+)/.exec(m.score);
        if (sm) { st.runs = Number(sm[1]); st.wk = Number(sm[2]); st.has = true; }
      }
      renderLive(S.matchKey);
      if (m.teams && $("matchTeams")) $("matchTeams").textContent = m.teams;
      break;
    }
    case "match_update":
    case "entity_snapshot": {
      if (m.entity_match_id && S.matchKey && String(m.entity_match_id) !== S.matchKey) break;
      if (m.teams && $("matchTeams")) $("matchTeams").textContent = m.teams;
      if (!S.matchKey) break;
      const st = ms(S.matchKey);
      const sm = /(\d+)\s*[-/]\s*(\d+)/.exec(m.score || "");
      if (sm) { st.runs = Number(sm[1]); st.wk = Number(sm[2]); st.has = true; }
      if (m.over) st.ov = fmtOvers(m.over);
      applyBat(st, m);
      if (m.type === "entity_snapshot" && m.event && typeof m.event === "object" && m.event.type) handleLegacyMessage(m.event);
      renderLive(S.matchKey);
      break;
    }
    case "entity_match_info":
      if (m.teams && $("matchTeams")) $("matchTeams").textContent = m.teams;
      break;
    case "match_id_detected":
      if (m.match_id) {
        S.detectedMelbetId = m.match_id;
        if (!S.isLocked && $("matchKey")) $("matchKey").value = m.match_id;
        log(`# 🎯 Melbet match ${m.locked ? "(locked)" : "detected"}: ${m.match_id}`);
      }
      break;
    case "entity_active_match":
      if (m.match_id) { S.activeEntityId = m.match_id; if ($("entityKey")) $("entityKey").value = m.match_id; }
      if (m.melbet_match_id && $("matchKey")) $("matchKey").value = m.melbet_match_id;
      break;
    case "entity_push_status": setEntityStatus(m.status, m.messages); break;
    case "verified":
      setVerified(true);
      log(`# ✅ Verified → melbet=${m.match_id || ""} entity=${m.entity_match_id || ""}`, "ok");
      break;
    case "unlocked":
      setLock(false); S.lockedMelbetId = null;
      if ($("matchKey")) $("matchKey").value = S.detectedMelbetId || "";
      break;
    case "worker_error": log(`# ⚠️ ${esc(m.worker || "")}: ${esc(m.message || "")}`, true); break;
    case "event_movement": setBar("barClick", m.click || 0); setBar("barOdds", m.odds || 0); break;
    case "latency_update":
      if (typeof m.r === "number" && typeof m.b === "number") pieOnFast(m.r, m.b);
      break;
    case "bet_placed":
      if (m.bet_type) { bumpRingLegacy(m.bet_type); log(`[BET PLACED] ${esc(m.bet_type)}`); }
      break;
    case "guard_status": setGuard(!!m.killed); break;
    case "stake_update":
      if (m.stake && $("stakeInput")) $("stakeInput").value = m.stake;
      break;
    case "browser_status":
      if (!m.main) {
        S.isLocked = false; S.lockedMelbetId = null; S.detectedMelbetId = null; S.activeEntityId = null;
        if ($("matchKey")) $("matchKey").value = "";
        setBrowserReady(false);
      } else {
        setBrowserReady(true);
        if (m.match_key) {
          S.detectedMelbetId = m.match_key;
          if (!S.isLocked && $("matchKey")) $("matchKey").value = m.match_key;
        }
      }
      if (m.locked) setLock(true);
      if (m.verified) setVerified(true);
      if (m.entity_key) { S.activeEntityId = m.entity_key; if ($("entityKey")) $("entityKey").value = m.entity_key; }
      S.workerLaunched.batsman = !!m.batsman;
      S.workerLaunched.wicket = !!m.wicket;
      break;
    case "browser_closed":
      if (m.target === "main") {
        S.active = false; setActive(false);
        if ($("matchKey")) $("matchKey").value = "";
        if ($("verifyBtn")) { $("verifyBtn").classList.remove("verified"); $("verifyBtn").textContent = "VERIFY"; }
        setVerified(false); setBrowserReady(false);
        log(`# ⚠️ Main browser closed — UI reset`, "err");
      } else if (m.target) {
        S.workerLaunched[m.target] = false; setMulling(m.target, false);
        log(`# ⚠️ ${m.target} browser closed`, "err");
      }
      break;
    case "mulling_status":
      if (m.worker) setMulling(m.worker, !!m.enabled);
      break;
  }
}
function _handleOverend(st, live, matchId) {
  const comms = Array.isArray(live?.commentaries) ? live.commentaries : [];
  if (!comms.length) return;
  let newest = null;
  for (let i = comms.length - 1; i >= 0; i--) { if (comms[i] && comms[i].event === "overend") { newest = comms[i]; break; } }
  if (!newest) return;
  const oeNum = Number(newest.over);
  if (isNaN(oeNum) || oeNum <= 0) return;
  if (oeNum <= (st.lastOverendNum || 0)) return;
  const oeId = `oe_${oeNum}_${newest.score || ""}`;
  if (st.lastOverendId === oeId) return;
  st.lastOverendId = oeId; st.lastOverendNum = oeNum;
  clearBallTimers(st);
  if (st._dismissTimer) { clearTimeout(st._dismissTimer); st._dismissTimer = null; }
  st.phase = "over"; st.overNo = oeNum; st.cur = null; st.curOv = null; st.curBall = null; st.brk = "";
  if (st.dotsOver == null || st.dotsOver < oeNum - 1) st.dotsOver = oeNum - 1;
  renderBall(matchId);
}

/* ============================================================
   STATE SETTERS
   ============================================================ */
function setEntityStatus(status, messages) {
  const el = $("entityStatus");
  if (!el) return;
  const s = String(status || "").toLowerCase();
  const suffix = messages != null ? ` (${messages})` : "";
  if (s === "connected") { el.textContent = `● Connected${suffix}`; el.style.color = "var(--green)"; }
  else if (s === "connecting") { el.textContent = "◐ Connecting..."; el.style.color = "var(--yellow)"; }
  else if (s === "missing_token") { el.textContent = "⚠ Missing token"; el.style.color = "var(--red)"; }
  else { el.textContent = "○ Disconnected"; el.style.color = "var(--yellow)"; }
}
function setGuard(killed) {
  S.guardKilled = !!killed;
  setPill("Guard", killed ? "offline" : "online", killed ? "Killed" : "Guard");
  const b = $("bRestart"); if (!b) return;
  b.style.background = killed ? "var(--red)" : "";
  b.style.borderColor = killed ? "var(--red)" : "";
  b.style.color = killed ? "#fff" : "";
  b.title = killed ? "Kill-switch ON — click to resume" : "Kill-switch: stop all bets";
  b.innerHTML = killed ? '<i class="fa-solid fa-play"></i>' : '<i class="fa-solid fa-ban"></i>';
}
function setLock(isOn) {
  S.isLocked = !!isOn;
  const b = $("lockBtn"); if (!b) return;
  if (isOn) { b.className = "lock-btn locked"; b.innerHTML = '<i class="fa-solid fa-lock"></i> UNLOCK'; }
  else { b.className = "lock-btn unlocked"; b.innerHTML = '<i class="fa-solid fa-lock-open"></i> LOCK'; setVerified(false); }
}
function setVerified(isOn) {
  S.isVerified = !!isOn;
  const b = $("verifyBtn"); if (!b) return;
  b.classList.toggle("verified", isOn);
  b.textContent = isOn ? "VERIFIED ✓" : "VERIFY";
}
function setBrowserReady(ready) { setPill("Browser", ready ? "online" : "offline", ready ? "Browser" : "Browser OFF"); }
function setMulling(kind, on) {
  S.mulling[kind] = !!on;
  const cb = $(kind);
  if (cb) {
    cb.checked = !!on;
    const t = $(cb.dataset?.target);
    if (t) t.hidden = !on;
  }
  const btn = document.querySelector(`.mulling-btn[data-kind="${kind}"]`);
  if (btn) btn.classList.toggle("on", !!on);
}

/* ============================================================
   START / STOP / AUTH
   ============================================================ */
function startAll() {
  if (S.started) return;
  S.started = true;
  startLiveListener();
  log("# Live listener started.");
}
function stopAll() {
  S.started = false;
  stopLiveListener();
  pieOff();
  if (_baselineTimer) { clearTimeout(_baselineTimer); _baselineTimer = null; }
  if (_baselineAbort) { _baselineAbort.abort(); _baselineAbort = null; }
  setActive(false); resetBall();
  log("# Live listener stopped.");
}
function showApp() {
  const gate = $("authGate"), root = $("appRoot");
  if (gate) gate.hidden = true;
  if (root) root.style.display = "";
  startAll(); loadFixtures(); setLock(false); setBrowserReady(false); setGuard(false);
  setBar("barClick", 0); setBar("barOdds", 0);
}
function showGate() {
  const gate = $("authGate"), root = $("appRoot");
  if (gate) gate.hidden = false;
  if (root) root.style.display = "none";
  stopAll();
}

/* ============================================================
   ADMIN DROPDOWN
   ============================================================ */
function initAdminDropdown() {
  const btn = $("bAdmin");
  const dd  = $("adminDropdown");
  if (!btn || !dd) return;

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = dd.hidden;
    dd.hidden = !willOpen;
    btn.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) {
      renderAdminCurrentUser();
      renderAdminStatus();
      loadAdminUsers();
    }
  });

  document.addEventListener("click", (e) => {
    if (!dd.hidden && !dd.contains(e.target) && !btn.contains(e.target)) {
      dd.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dd.hidden) {
      dd.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    }
  });

  $("adminRefreshUsers")?.addEventListener("click", () => {
    renderAdminCurrentUser(); renderAdminStatus(); loadAdminUsers();
    log("# Admin panel refreshed");
  });
  $("adminLogoutBtn")?.addEventListener("click", () => $("logoutBtn")?.click());
  $("adminAddUser")?.addEventListener("click", promptAddUser);
}
function renderAdminCurrentUser() {
  let name = AUTH_USER;
  try {
    const raw = sessionStorage.getItem(AUTH_KEY);
    if (raw === "1") name = AUTH_USER;
    else { const parsed = JSON.parse(raw || "null"); name = parsed?.username || AUTH_USER; }
  } catch {}
  const display = name || "admin";
  if ($("adminUserName")) $("adminUserName").textContent = display;
  if ($("adminAvatar"))   $("adminAvatar").textContent   = display.slice(0, 1).toUpperCase();
  if ($("adminUserRole")) $("adminUserRole").textContent = display === AUTH_USER ? "Super Admin" : "Operator";
  if ($("adminUserMeta")) {
    const ts = Number(sessionStorage.getItem(AUTH_KEY + ":ts")) || Date.now();
    $("adminUserMeta").textContent = `Session started ${new Date(ts).toLocaleTimeString()}`;
  }
}
function renderAdminStatus() {
  const list = $("adminStatusList"); if (!list) return;
  const mullingOn = Object.entries(S.mulling).filter(([, v]) => v).map(([k]) => k);
  const wsOpen = S.ws && S.ws.readyState === WebSocket.OPEN;
  const rows = [
    { label: "Guard",    val: S.guardKilled ? "KILLED" : "OK",      cls: S.guardKilled ? "val-off" : "val-ok" },
    { label: "Lock",     val: S.isLocked ? "LOCKED" : "OFF",        cls: S.isLocked ? "val-warn" : "" },
    { label: "Verified", val: S.isVerified ? "YES" : "NO",          cls: S.isVerified ? "val-ok" : "" },
    { label: "WS",       val: wsOpen ? "OPEN" : "CLOSED",            cls: wsOpen ? "val-ok" : "val-off" },
    { label: "Active",   val: S.activeEntityId || S.matchKey || "—", cls: "" },
    { label: "Mulling",  val: mullingOn.length ? mullingOn.join(",") : "none", cls: mullingOn.length ? "val-warn" : "" },
  ];
  list.innerHTML = rows.map(r => `<div class="admin-status-row"><span>${esc(r.label)}</span><span class="${r.cls}">${esc(r.val)}</span></div>`).join("");
}
async function loadAdminUsers() {
  const list = $("adminUsersList"); if (!list) return;
  list.innerHTML = '<div class="admin-users-empty"><i class="fa-solid fa-circle-notch fa-spin"></i> Loading…</div>';
  let users = [];
  try {
    const res = await fetch(`${API_BASE}/api/users`, { credentials: "include" });
    if (res.ok) {
      const j = await res.json();
      users = j.users || j.data || (Array.isArray(j) ? j : []);
    }
  } catch (_) {}
  if (!Array.isArray(users) || !users.length) {
    users = [
      { id: "1", username: AUTH_USER, role: "Super Admin", status: "active", last_login: Date.now() },
      { id: "2", username: "operator1", role: "Operator", status: "active", last_login: null },
      { id: "3", username: "operator2", role: "Operator", status: "active", last_login: null },
      { id: "4", username: "viewer",    role: "Viewer",   status: "disabled", last_login: null },
    ];
  }
  renderAdminUsers(users);
}
function renderAdminUsers(users) {
  const list = $("adminUsersList"); if (!list) return;
  if (!users.length) { list.innerHTML = '<div class="admin-users-empty">No users</div>'; return; }
  list.innerHTML = users.map(u => {
    const name = u.username || "?";
    const initial = name.slice(0, 1).toUpperCase();
    const role = u.role || "User";
    const status = (u.status || "active").toLowerCase();
    const statusCls = status === "active" ? "ok" : status === "disabled" ? "off" : "warn";
    return `
      <div class="admin-user-row" data-user="${esc(name)}">
        <div class="admin-user-avatar small">${esc(initial)}</div>
        <div class="admin-user-row-info">
          <div class="admin-user-row-name">${esc(name)}</div>
          <div class="admin-user-row-role">${esc(role)}</div>
        </div>
        <span class="admin-user-badge ${statusCls}">${esc(status)}</span>
        <button type="button" class="admin-user-action" data-action="edit" data-user="${esc(name)}" title="Edit">
          <i class="fa-solid fa-pen"></i>
        </button>
        <button type="button" class="admin-user-action danger" data-action="delete" data-user="${esc(name)}" title="Delete">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>`;
  }).join("");
  list.querySelectorAll(".admin-user-action").forEach(b => {
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const user = b.dataset.user, act = b.dataset.action;
      if (act === "edit")   await promptEditUser(user);
      if (act === "delete") await promptDeleteUser(user);
    });
  });
}
async function promptAddUser() {
  const username = prompt("New username:"); if (!username) return;
  const role = (prompt("Role (admin/operator/viewer):", "operator") || "operator").toLowerCase();
  const password = prompt("Password:") || "";
  if (!password) return log("# Password required", true);
  try {
    const res = await postJson("/api/users", { username, role, password });
    if (res?.status === "success") { log(`# ✅ User created: ${esc(username)}`, "ok"); loadAdminUsers(); }
    else log(`# ❌ ${esc(res?.message || "Create failed")}`, "err");
  } catch (e) { log(`# ❌ ${esc(e.message)}`, "err"); }
}
async function promptEditUser(username) {
  const role = prompt(`New role for "${username}" (admin/operator/viewer):`, "operator"); if (!role) return;
  try {
    const res = await postJson(`/api/users/${encodeURIComponent(username)}`, { role: role.toLowerCase() });
    if (res?.status === "success") { log(`# ✅ User updated: ${esc(username)}`, "ok"); loadAdminUsers(); }
    else log(`# ❌ ${esc(res?.message || "Update failed")}`, "err");
  } catch (e) { log(`# ❌ ${esc(e.message)}`, "err"); }
}
async function promptDeleteUser(username) {
  const ok = await confirmDialog(`Delete user "${username}"?`, "এই ইউজারটি মুছে ফেললে আর লগইন করতে পারবে না। নিশ্চিত?", true);
  if (!ok) return;
  try {
    const res = await postJson(`/api/users/${encodeURIComponent(username)}/delete`, {});
    if (res?.status === "success") { log(`# User deleted: ${esc(username)}`, "warn"); loadAdminUsers(); }
    else log(`# ❌ ${esc(res?.message || "Delete failed")}`, "err");
  } catch (e) { log(`# ❌ ${esc(e.message)}`, "err"); }
}

/* ============================================================
   WIRE UP
   ============================================================ */
window.addEventListener("DOMContentLoaded", () => {
  const canvasEl = $("latChart");
  if (canvasEl && window.Chart) {
    chart = new Chart(canvasEl, {
      type: "pie",
      data: { labels: ["R", "B"], datasets: [{ data: [1, 1], backgroundColor: [GREY, GREY], borderColor: "#fff", borderWidth: 1.5 }] },
      options: { responsive: false, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, tooltip: { enabled: false } } }
    });
  } else if (canvasEl && !window.Chart) log("# Chart.js not loaded — pie chart disabled", true);

  initRings();
  initAdminDropdown();

  if (AUTH_ENABLED) {
    if (sessionStorage.getItem(AUTH_KEY) === "1") showApp();
    else showGate();

    $("authForm")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const u = $("authUser").value.trim();
      const p = $("authPass").value;
      if (u === AUTH_USER && p === AUTH_PASS) {
        sessionStorage.setItem(AUTH_KEY, "1");
        sessionStorage.setItem(AUTH_KEY + ":ts", String(Date.now()));
        setErr("authErr", "");
        showApp();
      } else setErr("authErr", "ভুল ইউজারনেম বা পাসওয়ার্ড");
    });

    $("logoutBtn")?.addEventListener("click", async () => {
      if (Object.values(S.mulling).some(Boolean)) {
        const ok = await confirmDialog("Logout?", "Mulling এখনো চালু আছে। Logout করলে সিস্টেম চলতে থাকবে, কিন্তু UI থেকে নিয়ন্ত্রণ হারাবেন।", true);
        if (!ok) return;
      }
      sessionStorage.removeItem(AUTH_KEY);
      sessionStorage.removeItem(AUTH_KEY + ":ts");
      showGate();
    });
  } else showApp();

  $("clearTerminal")?.addEventListener("click", () => { if (EL.terminal) EL.terminal.innerHTML = ""; });
  $("refreshFixtures")?.addEventListener("click", () => loadFixtures());

  async function launchMain() {
    const url = $("site")?.value.trim() || "";
    if (!url) { setErr("errSite", "Website URL required"); return; }
    setErr("errSite", "");
    log(`# Launching main browser: ${url}`);
    const res = await postJson("/api/launch", { website_url: url });
    if (res?.status === "success") log(`# ✅ ${res.message || "Browser opened"}`, "ok");
    else log(`# ❌ ${res?.message || "Launch failed"}`, "err");
  }
  $("submitSiteBtn")?.addEventListener("click", () => withBusy($("submitSiteBtn"), launchMain));
  $("bAuto")?.addEventListener("click", () => withBusy($("bAuto"), launchMain));

  $("bRestart")?.addEventListener("click", async () => {
    const arming = !S.guardKilled;
    if (arming) {
      const ok = await confirmDialog("Engage Kill-Switch?", "সমস্ত worker ও বেট প্লেসমেন্ট তাৎক্ষণিক বন্ধ হবে। আপনি Resume না করা পর্যন্ত কোনো বেট যাবে না।", true);
      if (!ok) return;
    }
    await withBusy($("bRestart"), async () => {
      const res = await postJson(arming ? "/api/guard/kill" : "/api/guard/resume", {});
      if (res?.status === "success") log(`# ${res.message}`, arming ? "warn" : "ok");
      else log(`# ❌ ${res?.message || "Kill-switch request failed"}`, "err");
    });
  });

  $("bStop")?.addEventListener("click", async () => {
    if (Object.values(S.mulling).some(Boolean)) {
      const ok = await confirmDialog("Stop All Workers?", "সব চলমান মুলিং ও ব্রাউজার বন্ধ হবে। নিশ্চিত?", true);
      if (!ok) return;
    }
    await withBusy($("bStop"), async () => {
      log("# Stop requested — disarming all workers…", "warn");
      try { await postJson("/api/stop-all", {}); } catch {}
      stopAll(); setActive(false); blankViewport();
      log("# ✅ All stopped");
    });
  });

  let parseTimer = null;
  $("matchUrl")?.addEventListener("input", () => {
    clearTimeout(parseTimer);
    parseTimer = setTimeout(async () => {
      if (S.isLocked) return;
      const url = $("matchUrl").value.trim();
      if (!url) { setErr("errMatchUrl", ""); return; }
      const res = await postJson("/api/parse-match-url", { url });
      if (res?.status === "success") {
        if ($("matchKey")) $("matchKey").value = res.match_id;
        setErr("errMatchUrl", "");
        log(`# Match URL থেকে match ID: ${res.match_id}`);
      } else setErr("errMatchUrl", res?.message || "URL থেকে match key পাওয়া যায়নি");
    }, 400);
  });

  $("lockBtn")?.addEventListener("click", async () => {
    if (!S.isLocked) {
      const mid = ($("matchKey")?.value || "").trim();
      if (!mid) { setErr("errMatchKey", "আগে ব্রাউজারে ম্যাচ খুলুন — match ID detected হয়নি"); return; }
      setErr("errMatchKey", "");
      await withBusy($("lockBtn"), async () => {
        const res = await postJson("/api/lock", { match_id: mid });
        if (res?.status === "success") { S.lockedMelbetId = res.match_id || mid; setLock(true); log(`# 🔒 Locked: ${S.lockedMelbetId}`, "ok"); }
        else log(`# ❌ ${res?.message || "Lock failed"}`, "err");
      });
    } else {
      if (Object.values(S.mulling).some(Boolean)) {
        const ok = await confirmDialog("Unlock Match?", "Mulling চলাকালীন Unlock করলে বেট ভুল ম্যাচে যেতে পারে। নিশ্চিত?", true);
        if (!ok) return;
      }
      await withBusy($("lockBtn"), async () => {
        const res = await postJson("/api/unlock", {});
        if (res?.status === "success") { setLock(false); log("# Match unlocked", "ok"); }
      });
    }
  });
  $("resetLockBtn")?.addEventListener("click", async () => {
    await withBusy($("resetLockBtn"), async () => {
      try { await postJson("/api/unlock", {}); } catch {}
      setLock(false); log("# Lock reset");
    });
  });

  $("verifyBtn")?.addEventListener("click", async () => {
    if (S.isVerified) return;
    const url = $("matchUrl")?.value.trim() || "";
    if (!url) { setErr("errMatchUrl", "Match URL required"); return; }
    if (!S.isLocked) { setErr("errMatchUrl", "আগে LOCK করুন"); return; }
    if (!S.selectedEntityId && !($("entityKey")?.value || "").trim()) { setErr("errEntityKey", "আগে একটি fixture সিলেক্ট করুন"); return; }
    const mid = ($("matchKey")?.value || "").trim();
    if (!mid) { setErr("errMatchKey", "Melbet match ID missing"); return; }
    setErr("errMatchUrl", ""); setErr("errEntityKey", ""); setErr("errMatchKey", "");
    await withBusy($("verifyBtn"), async () => {
      log("# Verifying match URL…");
      const res = await postJson("/api/verify-match-url", {
        url, match_id: mid,
        entity_match_id: S.selectedEntityId || ($("entityKey")?.value || ""),
        format: S.selectedFormat || ($("type")?.value || ""),
        title: S.selectedFixture?.title || "",
      });
      if (res?.status === "success") { setVerified(true); log(`# ✅ Verified → melbet=${res.match_id || mid} entity=${res.entity_match_id || ""}`, "ok"); }
      else { log(`# ❌ ${res?.message || "Verify failed"}`, "err"); setErr("errMatchUrl", res?.message || "Verification failed"); }
    });
  });
  $("resetVerifyBtn")?.addEventListener("click", () => { setVerified(false); log("# Verify reset"); });

  $("applyProxyBtn")?.addEventListener("click", async () => {
    const proxy = $("proxyInput")?.value.trim() || "";
    if (!proxy) return log("# Proxy URL required", true);
    try {
      const res = await postJson("/api/proxy/apply", { proxy });
      if (res?.status === "success") {
        if ($("proxyStatus")) { $("proxyStatus").textContent = `Active: ${proxy}`; $("proxyStatus").style.color = "var(--green)"; }
        log("# ✅ Proxy applied");
      } else log(`# ❌ ${esc(res?.message || "Proxy apply failed")}`, true);
    } catch (err) { log(`# ❌ ${esc(err.message)}`, true); }
  });
  $("resetProxyBtn")?.addEventListener("click", async () => {
    if ($("proxyInput")) $("proxyInput").value = "";
    if ($("proxyStatus")) { $("proxyStatus").textContent = "No proxy active"; $("proxyStatus").style.color = "var(--text-muted)"; }
    try { await postJson("/api/proxy/reset", {}); } catch {}
    log("# Proxy reset");
  });

  async function applyStake(val) {
    const s = Number(val);
    if (!Number.isFinite(s) || s < 1) return log("# ❌ Invalid stake", true);
    try {
      const res = await postJson("/api/stake", { stake: s });
      if (res?.status === "success") {
        if ($("stakeInput")) $("stakeInput").value = s;
        document.querySelectorAll(".stake-preset").forEach(b => b.classList.toggle("active", Number(b.dataset.stake) === s));
        log(`# ✅ Stake = ${s}`);
      } else log(`# ❌ ${esc(res?.message || "Stake apply failed")}`, true);
    } catch (err) { log(`# ❌ ${esc(err.message)}`, true); }
  }
  $("applyStakeBtn")?.addEventListener("click", () => applyStake($("stakeInput")?.value));
  $("resetStakeBtn")?.addEventListener("click", () => applyStake(15));
  document.querySelectorAll(".stake-preset").forEach(btn => btn.addEventListener("click", () => applyStake(btn.dataset.stake)));

  document.querySelectorAll("input.radio-look[data-kind]").forEach(cb => {
    cb.addEventListener("change", async () => {
      const kind = cb.dataset.kind;
      const target = $(cb.dataset.target);
      if (!cb.checked) { if (target) target.hidden = true; return; }
      document.querySelectorAll("input.radio-look[data-kind]").forEach(o => {
        if (o !== cb) { o.checked = false; const t = $(o.dataset.target); if (t) t.hidden = true; }
      });
      if (kind === "batsman" || kind === "wicket") {
        if (!S.workerLaunched[kind]) {
          const url = $("site")?.value.trim() || "";
          if (!url) { cb.checked = false; setErr("errSite", "Website URL required"); return; }
          log(`# Launching ${kind} browser (separate profile)…`);
          const res = await postJson(`/api/launch-worker/${kind}`, { website_url: url });
          if (res?.status === "success") {
            S.workerLaunched[kind] = true;
            log(`# ✅ ${kind} browser opened — login + open verified match URL manually`, "ok");
            if (target) target.hidden = false;
          } else { cb.checked = false; log(`# ❌ ${kind} launch failed: ${res?.message || ""}`, "err"); }
        } else if (target) target.hidden = false;
      } else if (target) target.hidden = false;
    });
  });

  document.querySelectorAll(".mulling-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const kind = btn.dataset.kind; if (!kind) return;
      const wanted = !S.mulling[kind];
      if (wanted) {
        if (S.guardKilled) { log("# Kill-switch ON — আগে Resume করুন", "err"); return; }
        if (!S.isVerified) { log("# Verify a match first", "err"); return; }
        if (!S.activeEntityId && !($("entityKey")?.value || "").trim()) { log("# No active entity match", "err"); return; }
        if ((kind === "batsman" || kind === "wicket") && !S.workerLaunched[kind]) { log(`# Open ${kind} browser first (click checkbox)`, "err"); return; }
        const ok = await confirmDialog(`${kind.toUpperCase()} Mulling চালু?`, `${kind} worker সক্রিয়ভাবে বেট প্লেস শুরু করবে। নিশ্চিত?`, false);
        if (!ok) return;
      }
      await withBusy(btn, async () => {
        log(`# ${kind} mulling → ${wanted ? "ON" : "OFF"}…`);
        const res = await postJson(`/api/mulling/${kind}`, { enabled: wanted });
        if (res?.status === "success") { setMulling(kind, wanted); log(`# ✅ ${res.message || `${kind} mulling ${wanted ? "ON" : "OFF"}`}`, "ok"); }
        else log(`# ❌ ${res?.message || "Mulling failed"}`, "err");
      });
    });
  });

  document.querySelectorAll(".btns .stop").forEach(btn => {
    btn.addEventListener("click", async () => {
      const kind = btn.dataset.kind;
      if (!kind || !S.mulling[kind]) return;
      await withBusy(btn, async () => {
        const res = await postJson(`/api/mulling/${kind}`, { enabled: false });
        if (res?.status === "success") { setMulling(kind, false); log(`# ${kind} mulling stopped`, "warn"); }
      });
    });
  });

  $("activeBtn")?.addEventListener("click", activateMatch);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      loadFixtures(true);
      if (_pieData.dirty) _pieScheduleRaf();
      if (S.started && (!S.ws || S.ws.readyState !== WebSocket.OPEN)) startLiveListener();
    }
  });

  setInterval(() => loadFixtures(true), FIXTURE_POLL_MS);

  window.addEventListener("beforeunload", (e) => {
    if (Object.values(S.mulling).some(Boolean)) { e.preventDefault(); e.returnValue = ""; }
  });

  setBallIdle();
});