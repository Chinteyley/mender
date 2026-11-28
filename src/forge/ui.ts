// Server-rendered forge pages. A small script swaps <main> in place whenever the
// forge reports a change, so the page stays live without reloading.
import { CSS, ago, esc } from "../ui/style.ts";
import type { CheckRunRow, CommentRow, EventRow, IssueRow } from "./db.ts";

const LIVE = `<script>
const es = new EventSource('/events/stream'); let t;
es.onmessage = () => { clearTimeout(t); t = setTimeout(async () => {
  const r = await fetch(location.href); const d = new DOMParser().parseFromString(await r.text(), 'text/html');
  const m = d.querySelector('main'); if (m) document.querySelector('main').replaceWith(m);
}, 150); };
</script>`;

function page(title: string, crumb: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body>
<header class="top"><span class="brand">forge</span><span class="crumb">${crumb}</span><span class="grow"></span><span class="pill gray">local sandbox</span></header>
<main>${body}</main>${LIVE}</body></html>`;
}

export function checkPill(c: Pick<CheckRunRow, "status" | "conclusion"> | undefined) {
  if (!c) return `<span class="pill gray">no checks</span>`;
  if (c.status !== "completed") return `<span class="pill amber"><span class="dot"></span>running</span>`;
  if (c.conclusion === "success") return `<span class="pill green"><span class="dot"></span>passing</span>`;
  return `<span class="pill red"><span class="dot"></span>failing</span>`;
}

const stateLabel = (i: IssueRow) => {
  if (i.state === "merged") return `<span class="pill blue">merged</span>`;
  if (i.state === "closed") return `<span class="pill gray">closed</span>`;
  return `<span class="pill green">open</span>`;
};

function eventLine(e: EventRow) {
  const p = JSON.parse(e.payload) as Record<string, unknown>;
  let what = e.type;
  if (e.type === "push") what = `pushed ${String(p.ref).replace("refs/heads/", "")} @ ${String(p.sha).slice(0, 7)}`;
  if (e.type === "push.refused") what = `<span style="color:var(--red)">push refused</span>: ${esc(p.reason)}`;
  if (e.type === "check_run.completed") what = `check #${esc(p.id)} ${p.conclusion === "success" ? '<span style="color:var(--green)">passed</span>' : '<span style="color:var(--red)">failed</span>'} on ${esc(String(p.ref).replace("refs/heads/", ""))}`;
  if (e.type === "pull_request.opened") what = `opened PR #${esc(p.number)}: ${esc(p.title)}`;
  if (e.type === "issue.opened") what = `opened issue #${esc(p.number)}: ${esc(p.title)}`;
  if (e.type === "comment.created") what = `commented on #${esc(p.number)}`;
  if (e.type === "merge.refused") what = `<span style="color:var(--red)">merge refused</span> on #${esc(p.number)}`;
  if (e.type === "pull_request.merged") what = `merged #${esc(p.number)}`;
  if (e.type.startsWith("webhook") || e.type === "push.accepted") return "";
  return `<div><span class="mono faint" style="width:70px">${esc(ago(e.ts))}</span><b style="width:80px">${esc(e.actor)}</b><span class="grow truncate">${what}</span></div>`;
}

export function renderRepo(repo: string, branches: { name: string; sha: string }[], issues: IssueRow[], checks: CheckRunRow[], events: EventRow[]) {
  const latest = (ref: string) => checks.find((c) => c.ref === ref);
  const branchRows = branches
    .map((b) => {
      const c = latest(`refs/heads/${b.name}`);
      return `<div><code class="grow">${esc(b.name)}</code><code class="faint">${esc(b.sha.slice(0, 7))}</code>${c ? `<a href="/${esc(repo)}/checks/${c.id}">${checkPill(c)}</a>` : checkPill(undefined)}</div>`;
    })
    .join("");
  const issueRows = issues
    .map((i) => `<div>${stateLabel(i)}<span class="faint mono">#${i.number}</span><a class="grow truncate" href="/${esc(repo)}/${i.kind === "pull" ? "pull" : "issues"}/${i.number}">${esc(i.title)}</a><span class="dim">${i.kind === "pull" ? "PR" : "issue"} · ${esc(i.author)}</span></div>`)
    .join("");
  const checkRows = checks
    .slice(0, 12)
    .map((c) => `<div><a href="/${esc(repo)}/checks/${c.id}">${checkPill(c)}</a><span class="mono faint">#${c.id}</span><code class="grow truncate">${esc(c.ref.replace("refs/heads/", ""))}</code><code class="faint">${esc(c.sha.slice(0, 7))}</code><span class="dim">${esc(c.source)} · ${esc(ago(c.started_at))}</span></div>`)
    .join("");
  const main = latest("refs/heads/main");
  return page(
    repo,
    esc(repo),
    `<div style="display:flex;align-items:center;gap:14px"><h1>${esc(repo)}</h1>${main ? `<a href="/${esc(repo)}/checks/${main.id}">${checkPill(main)}</a>` : ""}<span class="dim">main</span></div>
<div class="grid2"><div><h2>Branches</h2><div class="card rows">${branchRows || '<div class="dim">none</div>'}</div>
<h2>Pull requests &amp; issues</h2><div class="card rows">${issueRows || '<div class="dim">none</div>'}</div></div>
<div><h2>Check runs</h2><div class="card rows">${checkRows || '<div class="dim">none</div>'}</div>
<h2>Activity</h2><div class="card rows">${events.map(eventLine).filter(Boolean).join("") || '<div class="dim">none</div>'}</div></div></div>`,
  );
}

export function renderCheck(c: CheckRunRow) {
  return page(
    `check #${c.id}`,
    `<a href="/${esc(c.repo)}">${esc(c.repo)}</a> / check #${c.id}`,
    `<div style="display:flex;align-items:center;gap:14px"><h1>Check #${c.id} · ${esc(c.name)}</h1>${checkPill(c)}</div>
<p class="dim"><code>${esc(c.ref.replace("refs/heads/", ""))}</code> @ <code>${esc(c.sha.slice(0, 7))}</code> · ${esc(c.source)} · ${esc(ago(c.started_at))}</p>
<div class="card log"><pre>${esc(c.log)}</pre></div>`,
  );
}

function colorDiff(diff: string) {
  return diff
    .split("\n")
    .map((l) => {
      if (l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ")) return `<span class="meta">${esc(l)}</span>`;
      if (l.startsWith("@@")) return `<span class="hunk">${esc(l)}</span>`;
      if (l.startsWith("+")) return `<span class="add">${esc(l)}</span>`;
      if (l.startsWith("-")) return `<span class="del">${esc(l)}</span>`;
      return esc(l);
    })
    .join("\n");
}

export function renderIssue(issue: IssueRow, comments: CommentRow[], diff: string, checks: CheckRunRow[]) {
  const labels = (JSON.parse(issue.labels) as string[]).map((l) => `<span class="pill violet" style="color:var(--violet);border-color:#3d3366">${esc(l)}</span>`).join(" ");
  const pr = issue.kind === "pull";
  const checkRows = checks.map((c) => `<div><a href="/${esc(issue.repo)}/checks/${c.id}">${checkPill(c)}</a><span class="grow">forge-ci / ${esc(c.name)} <span class="faint mono">#${c.id}</span></span><span class="dim">${esc(ago(c.completed_at ?? c.started_at))}</span></div>`).join("");
  const commentBlocks = comments
    .map((c) => `<div class="card" style="margin-top:12px"><div style="padding:8px 14px;border-bottom:1px solid var(--line)"><b>${esc(c.author)}</b> <span class="faint">${esc(ago(c.created_at))}</span></div><div class="body"><pre style="font-family:var(--sans);font-size:14px">${esc(c.body)}</pre></div></div>`)
    .join("");
  return page(
    `#${issue.number} ${issue.title}`,
    `<a href="/${esc(issue.repo)}">${esc(issue.repo)}</a> / ${pr ? "pull" : "issues"} #${issue.number}`,
    `<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><h1>${esc(issue.title)} <span class="faint">#${issue.number}</span></h1>${stateLabel(issue)} ${labels}</div>
<p class="dim"><b>${esc(issue.author)}</b> opened this ${pr ? `pull request · <code>${esc(issue.head)}</code> → <code>${esc(issue.base)}</code>` : "issue"} · ${esc(ago(issue.created_at))}</p>
<div class="card body"><pre style="font-family:var(--sans);font-size:14px">${esc(issue.body)}</pre></div>
${pr ? `<h2>Checks</h2><div class="card rows">${checkRows || '<div class="dim">waiting for CI</div>'}</div><h2>Diff</h2><div class="card diff"><pre>${colorDiff(diff)}</pre></div>` : ""}
${comments.length ? `<h2>Comments</h2>${commentBlocks}` : ""}`,
  );
}
