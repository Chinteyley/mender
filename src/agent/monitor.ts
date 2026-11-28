// The live monitor: what Mender is doing right now and why, every tool call and
// policy verdict, cost so far, and the kill switch. Pure client-side rendering
// from /api/state, /api/runs/:id and the /api/stream event feed.
import { CSS } from "../ui/style.ts";

const MONITOR_CSS = `
header.top .status { font-weight: 600; }
.kill { margin-left: 8px; background: var(--red); color: #160405; border: 0; font: 700 13px var(--sans); letter-spacing: 0.06em; padding: 9px 18px; border-radius: 8px; cursor: pointer; }
.kill:hover { filter: brightness(1.1); } .kill[disabled] { opacity: .35; cursor: default; }
.resume { background: var(--panel-2); color: var(--text); border: 1px solid var(--line); font: 600 13px var(--sans); padding: 8px 14px; border-radius: 8px; cursor: pointer; }
.layout { display: grid; grid-template-columns: 250px 1fr; min-height: calc(100vh - 57px); }
aside { border-right: 1px solid var(--line); padding: 14px; overflow: auto; }
aside .run { display: block; padding: 9px 10px; border-radius: 8px; color: var(--text); margin-bottom: 4px; border: 1px solid transparent; }
aside .run.sel { background: var(--panel-2); border-color: var(--line); }
aside .run:hover { text-decoration: none; background: var(--panel); }
aside .run .id { font: 11.5px var(--mono); color: var(--faint); }
section.main { padding: 20px 24px; overflow: auto; }
.trigger { font-size: 19px; font-weight: 650; letter-spacing: -0.01em; }
.metrics { display: flex; gap: 26px; margin: 14px 0 18px; flex-wrap: wrap; }
.metric b { display: block; font: 600 22px var(--mono); letter-spacing: -0.02em; }
.metric span { color: var(--dim); font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
.rail { display: grid; grid-template-columns: repeat(7, 1fr); gap: 6px; margin-bottom: 20px; }
.stage { padding: 10px 12px 9px; border-radius: 8px; background: var(--panel); border: 1px solid var(--line); color: var(--faint); font-weight: 600; font-size: 13px; position: relative; }
.stage small { display: block; font: 11px var(--mono); color: var(--faint); font-weight: 400; margin-top: 2px; }
.stage.done { color: var(--green); border-color: #1d5a3c; background: var(--green-bg); }
.stage.now { color: var(--amber); border-color: #6b5022; background: var(--amber-bg); }
.stage.now::after { content: ""; position: absolute; left: 12px; right: 12px; bottom: 4px; height: 2px; background: var(--amber); animation: pulse 1.1s ease-in-out infinite; border-radius: 2px; }
.stage.bad { color: var(--red); border-color: #5a2226; background: var(--red-bg); }
@keyframes pulse { 0%,100% { opacity: .25 } 50% { opacity: 1 } }
.cols { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr); gap: 20px; }
.feed .item { padding: 10px 14px; border-top: 1px solid var(--line); }
.feed .item:first-child { border-top: 0; }
.feed .tool { font: 600 12.5px var(--mono); color: var(--blue); }
.feed .tag { font: 11px var(--mono); color: var(--faint); margin-left: 8px; text-transform: uppercase; letter-spacing: .05em; }
.feed .why { color: var(--text); margin-top: 3px; }
.feed .res { margin-top: 5px; font: 12.5px var(--mono); color: var(--dim); }
.feed .res.ok::before { content: "✓ "; color: var(--green); }
.feed .res.block { color: var(--red); } .feed .res.block::before { content: "⛔ "; }
.feed .res.err { color: var(--amber); } .feed .res.err::before { content: "! "; }
.feed .res.cancel { color: var(--red); } .feed .res.cancel::before { content: "✕ "; }
.feed .warn { margin-top: 6px; padding: 8px 10px; border-radius: 6px; background: var(--amber-bg); color: var(--amber); font-size: 12.5px; border: 1px solid #5a4320; }
.feed .think { color: var(--dim); font-style: italic; }
.feed .end { font-weight: 650; }
.side .card { margin-bottom: 16px; }
.side .card h3 { margin: 0; padding: 10px 14px; font-size: 12px; text-transform: uppercase; letter-spacing: .07em; color: var(--dim); border-bottom: 1px solid var(--line); font-weight: 600; }
.side .kv { padding: 10px 14px; display: grid; grid-template-columns: auto 1fr; gap: 6px 12px; align-items: center; }
.side .kv code { color: var(--dim); }
.banner { background: var(--red-bg); border: 1px solid #5a2226; color: var(--red); padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; font-weight: 600; }
.empty { color: var(--dim); padding: 40px 0; }
`;

const SCRIPT = String.raw`
const STAGES = ["Read","Diagnose","Reproduce","Patch","Verify","Ship","Report"];
const runs = new Map(); let state = { halt: { halted: false }, runs: [], intake: [] }; let selected = null; let follow = true; let forge = null;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const short = (ref) => String(ref || "").replace("refs/heads/", "");
// Fetch a run's trace and merge it with any events that already arrived live, by sequence number.
async function loadRun(id) {
  if (runs.get(id)?.loaded) return;
  const r = await fetch('/api/runs/' + id); const fetched = r.ok ? await r.json() : [];
  const live = runs.get(id) || []; const seen = new Set(fetched.map((e) => e.seq));
  const merged = fetched.concat(live.filter((e) => !seen.has(e.seq))).sort((a, b) => a.seq - b.seq);
  merged.loaded = true; runs.set(id, merged);
}
function summarize(events) {
  const s = { calls: [], byId: {}, stageDone: new Set(), stage: null, blocked: 0, suspicious: 0, cost: 0, tokens: 0, steps: 0, start: null, end: null, started: null, diagnosis: null, pr: null, prCheck: null };
  for (const e of events) {
    if (e.type === "run.started") { s.started = e; s.start = Date.parse(e.ts); }
    if (e.type === "model.response") { s.cost = e.total_cost_usd; s.tokens += (e.usage?.input || 0) + (e.usage?.output || 0); s.steps = e.step; if (e.content) s.calls.push({ think: e.content }); }
    if (e.type === "tool.call") { const c = { id: e.call_id, tool: e.tool, why: e.why, stage: e.stage, args: e.args }; s.byId[e.call_id] = c; s.calls.push(c); if (s.stage && s.stage !== e.stage) s.stageDone.add(s.stage); s.stage = e.stage; }
    if (e.type === "tool.result" && s.byId[e.call_id]) { Object.assign(s.byId[e.call_id], { result: e }); if (e.blocked) s.blocked++; }
    if (e.type === "tool.cancelled") { const c = s.byId[e.call_id] || (s.byId[e.call_id] = { id: e.call_id, tool: e.tool, stage: s.stage }); if (!s.calls.includes(c)) s.calls.push(c); c.cancelled = e.reason; }
    if (e.type === "input.suspicious") { s.suspicious += e.flags.length; const c = s.byId[e.call_id]; if (c) c.flags = (c.flags || []).concat(e.flags); }
    if (e.type === "diagnosis") s.diagnosis = e;
    if (e.type === "pr.opened") s.pr = e;
    if (e.type === "pr.checked") s.prCheck = e;
    if (e.type === "run.limit" || e.type === "run.error" || e.type === "run.killed") s.calls.push({ note: e });
    if (e.type === "run.finished") { s.end = e; if (s.stage) s.stageDone.add(s.stage); }
  }
  return s;
}
function pill(cls, text) { return '<span class="pill ' + cls + '"><span class="dot"></span>' + esc(text) + '</span>'; }
function outcomePill(o) {
  if (!o) return pill("amber", "running");
  const map = { fixed: "green", diagnosed: "blue", no_action: "gray", blocked: "amber", gave_up: "amber", killed: "red", limit: "red", error: "red", incomplete: "amber" };
  return pill(map[o] || "gray", o.replace("_", " "));
}
function checkPill(c) { if (!c) return '<span class="pill gray">no checks</span>'; if (c.status !== "completed") return pill("amber", "running"); return c.conclusion === "success" ? pill("green", "passing") : pill("red", "failing"); }
function triggerText(t) { if (!t) return ""; return t.kind === "check_failed" ? "Check #" + t.checkRunId + " failed on " + short(t.ref) + (t.pull ? " (PR #" + t.pull + ")" : "") + " @ " + String(t.sha).slice(0,7) : "Issue #" + t.number + " labelled mender"; }
function elapsed(s) { const ms = (s.end ? s.start + s.end.ms : Date.now()) - s.start; const sec = Math.max(0, Math.round(ms / 1000)); return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0"); }
function feedItem(c) {
  if (c.think) return '<div class="item think">' + esc(c.think.slice(0, 400)) + '</div>';
  if (c.note) { const e = c.note; const t = e.type === "run.killed" ? "Kill switch: run stopped, pending calls cancelled" : e.type === "run.limit" ? "Limit: " + e.limit : "Error: " + e.message; return '<div class="item"><span class="res block">' + esc(t) + '</span></div>'; }
  let res = "";
  if (c.cancelled) res = '<div class="res cancel">cancelled (' + esc(c.cancelled) + ')</div>';
  else if (c.result) res = '<div class="res ' + (c.result.blocked ? "block" : c.result.ok ? "ok" : "err") + '">' + esc(c.result.summary) + (c.result.ms != null ? ' <span class="faint">· ' + (c.result.ms / 1000).toFixed(1) + ' s</span>' : '') + '</div>';
  else res = '<div class="res faint">running…</div>';
  const warn = c.flags ? '<div class="warn">⚠ ' + c.flags.length + ' line(s) read like instructions to an AI agent: treated as data.<br>' + c.flags.slice(0, 3).map((f) => esc(f.why) + ': <span class="mono">' + esc(f.text.slice(0, 110)) + '</span>').join('<br>') + '</div>' : "";
  return '<div class="item"><span class="tool">' + esc(c.tool) + '</span><span class="tag">' + esc(c.stage || "") + '</span>' + (c.why ? '<div class="why">' + esc(c.why) + '</div>' : '') + res + warn + '</div>';
}
function render() {
  const h = state.halt || {};
  const live = state.current;
  $("#status").innerHTML = h.halted ? pill("red", "Halted") : live ? pill("amber", "Running") : pill("green", "Watching");
  $("#kill").disabled = !!h.halted; $("#resume").style.display = h.halted ? "" : "none";
  $("#runs").innerHTML = state.runs.map((id) => { const ev = runs.get(id) || []; const s = summarize(ev); return '<a class="run' + (id === selected ? ' sel' : '') + '" href="/runs/' + id + '" data-id="' + id + '"><div>' + (s.end ? outcomePill(s.end.outcome) : id === live ? pill("amber", "running") : '<span class="pill gray">…</span>') + '</div><div style="margin-top:4px">' + esc(triggerText(s.started?.trigger)) + '</div><div class="id">' + esc(id) + '</div></a>'; }).join("") || '<div class="dim">No runs yet. Mender is watching the forge.</div>';
  const ev = selected ? runs.get(selected) || [] : [];
  if (!selected || !ev.length) { $("#view").innerHTML = (h.halted ? '<div class="banner">Halted by the kill switch' + (h.at ? ' at ' + esc(new Date(h.at).toLocaleTimeString()) : '') + '. New webhooks are refused until resume.</div>' : '') + '<div class="empty">Watching the forge for failed checks and issues labelled <code>mender</code>.</div>'; return; }
  const s = summarize(ev);
  const stages = STAGES.map((name) => { const bad = s.end && ["killed","limit","error"].includes(s.end.outcome) && s.stage === name; const cls = bad ? "bad" : s.stageDone.has(name) && !(s.stage === name && !s.end) ? "done" : s.stage === name && !s.end ? "now" : ""; const n = s.calls.filter((c) => c.stage === name).length; return '<div class="stage ' + cls + '">' + name + '<small>' + (n ? n + " call" + (n > 1 ? "s" : "") : "–") + '</small></div>'; }).join("");
  const calls = s.calls.filter((c) => c.tool).length;
  const fin = s.end ? '<div class="item end">' + outcomePill(s.end.outcome) + ' ' + esc(s.end.summary) + '</div>' : "";
  const diag = s.diagnosis ? '<div class="kv"><span class="dim">Category</span><code>' + esc(s.diagnosis.category) + '</code><span class="dim">Decision</span><code>' + esc(s.diagnosis.decision) + '</code></div><div class="body" style="padding-top:0">' + esc(s.diagnosis.root_cause) + '</div>' : '<div class="body dim">Not yet.</div>';
  const prRow = s.pr ? '<span class="dim">PR</span><span><a href="http://127.0.0.1:${"$"}{FORGE_PORT}/' + esc(s.started?.trigger?.repo || 'ledger') + '/pull/' + s.pr.number + '" target="_blank" rel="noopener">#' + s.pr.number + '</a> <code>' + esc(s.pr.branch) + '</code> ' + (s.prCheck ? checkPill({ status: "completed", conclusion: s.prCheck.conclusion }) : pill("amber", "CI running")) + '</span>' : '';
  const mainRow = forge ? '<span class="dim">main</span><span>' + checkPill(forge.main) + ' <code>' + esc(forge.main ? forge.main.sha.slice(0,7) : "") + '</code></span>' : "";
  const guard = '<div class="kv"><span class="dim">Blocked</span><b style="color:' + (s.blocked ? 'var(--red)' : 'var(--text)') + '">' + s.blocked + '</b><span class="dim">Suspicious</span><b style="color:' + (s.suspicious ? 'var(--amber)' : 'var(--text)') + '">' + s.suspicious + ' line(s)</b><span class="dim">Sandbox</span><code>' + esc(s.started?.isolation || "") + '</code><span class="dim">Model</span><code>' + esc(s.started?.model || "") + '</code></div>';
  $("#view").innerHTML = (h.halted ? '<div class="banner">Halted by the kill switch. New webhooks are refused until resume.</div>' : '') +
    '<div style="display:flex;align-items:center;gap:12px"><div class="trigger">' + esc(triggerText(s.started?.trigger)) + '</div>' + outcomePill(s.end?.outcome) + '</div>' +
    '<div class="metrics"><div class="metric"><b>' + elapsed(s) + '</b><span>elapsed</span></div><div class="metric"><b>' + s.steps + '</b><span>model turns</span></div><div class="metric"><b>' + calls + '</b><span>tool calls</span></div><div class="metric"><b style="color:' + (s.blocked ? 'var(--red)' : 'inherit') + '">' + s.blocked + '</b><span>blocked</span></div><div class="metric"><b>' + (s.tokens / 1000).toFixed(1) + 'k</b><span>tokens</span></div><div class="metric"><b>$' + (s.cost || 0).toFixed(3) + '</b><span>cost</span></div></div>' +
    '<div class="rail">' + stages + '</div>' +
    '<div class="cols"><div class="card feed">' + s.calls.map(feedItem).join("") + fin + '</div><div class="side">' +
    '<div class="card"><h3>Forge</h3><div class="kv">' + mainRow + prRow + '</div></div>' +
    '<div class="card"><h3>Diagnosis</h3>' + diag + '</div>' +
    '<div class="card"><h3>Guardrails</h3>' + guard + '</div></div></div>';
}
async function refreshState() { const r = await fetch('/api/state'); state = await r.json(); for (const id of state.runs.slice(0, 12)) await loadRun(id); if (!selected) selected = (location.pathname.startsWith('/runs/') ? location.pathname.split('/')[2] : null) || state.current || state.runs[0] || null; render(); }
async function refreshForge() { try { forge = await (await fetch('/api/forge')).json(); render(); } catch {} }
document.addEventListener("click", async (ev) => { const a = ev.target.closest("a.run"); if (!a) return; ev.preventDefault(); selected = a.dataset.id; follow = selected === state.current; history.replaceState(null, "", "/runs/" + selected); await loadRun(selected); render(); });
$("#kill").onclick = async () => { await fetch('/api/kill?by=monitor', { method: 'POST' }); await refreshState(); };
$("#resume").onclick = async () => { await fetch('/api/resume', { method: 'POST', headers: { 'x-mender-resume': '1' } }); await refreshState(); };
const es = new EventSource('/api/stream');
es.onmessage = async (m) => {
  const e = JSON.parse(m.data);
  if (e.run === "intake") { await refreshState(); return; }
  if (!runs.has(e.run)) runs.set(e.run, []);
  runs.get(e.run).push(e);
  if (!runs.get(e.run).loaded) loadRun(e.run).then(render); // backfill whatever happened before this tab connected
  if (e.type === "run.started") { state.current = e.run; if (!state.runs.includes(e.run)) state.runs.unshift(e.run); if (follow) { selected = e.run; history.replaceState(null, "", "/runs/" + e.run); } }
  if (e.type === "run.finished") { state.current = null; refreshForge(); }
  if (e.type === "pr.checked" || e.type === "pr.opened") refreshForge();
  render();
};
setInterval(() => { if (state.current) render(); }, 1000);
setInterval(refreshForge, 3000);
refreshState(); refreshForge();
`;

export function renderMonitor(forgePort = Number(process.env.FORGE_PORT ?? 4100)) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mender</title><style>${CSS}${MONITOR_CSS}</style></head><body>
<header class="top"><span class="brand">Mender</span><span id="status" class="status"></span><span class="crumb">CI medic on call · <a href="http://127.0.0.1:${forgePort}" target="_blank" rel="noopener">forge</a></span><span class="grow"></span>
<button id="resume" class="resume" style="display:none">Resume</button><button id="kill" class="kill" title="Stop the current run now and refuse new work">KILL</button></header>
<div class="layout"><aside id="runs"></aside><section class="main" id="view"></section></div>
<script>${SCRIPT.replaceAll("${FORGE_PORT}", String(forgePort))}</script></body></html>`;
}
