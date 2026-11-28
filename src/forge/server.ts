// The sandbox forge: a GitHub-shaped REST API over SQLite and bare git repos,
// a CI runner on every push, webhooks to Mender, and a small web UI.
// Every API call is checked against the caller's token scopes.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AGENT_URL, FORGE_PORT, paths } from "../config.ts";
import { ZERO_SHA, bareDir, git, gitOk, identityEnv } from "../git.ts";
import { SCOPES, type Scope, loadTokens, sign } from "../tokens.ts";
import { runCi } from "./ci.ts";
import { type CheckRunRow, ForgeDb, type IssueRow } from "./db.ts";
import { renderCheck, renderIssue, renderRepo } from "./ui.ts";

const db = new ForgeDb();
const tokens = loadTokens();
const listeners = new Set<(type: string) => void>();
const changed = (type: string) => {
  for (const l of listeners) {
    try {
      l(type);
    } catch {
      listeners.delete(l); // a closed browser tab
    }
  }
};

type Actor = "owner" | "mender";

function actorFor(req: Request): Actor | null {
  const auth = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (auth === tokens.owner) return "owner";
  if (auth === tokens.mender) return "mender";
  return null;
}

const json = (data: unknown, status = 200) => Response.json(data, { status });
const deny = (status: number, message: string) => json({ error: message }, status);

async function webhook(event: string, payload: Record<string, unknown>) {
  const body = JSON.stringify({ event, ...payload });
  db.logEvent("webhook.sent", "forge", { event, ...payload });
  try {
    await fetch(`${AGENT_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forge-event": event, "x-forge-signature": await sign(tokens.webhookSecret, body) },
      body,
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    db.logEvent("webhook.failed", "forge", { event, error: err instanceof Error ? err.message : String(err) });
  }
}

function checkSummary(c: CheckRunRow) {
  const { log: _log, ...rest } = c;
  return rest;
}

function onCheckDone(run: CheckRunRow) {
  const branch = run.ref.replace(/^refs\/heads\//, "");
  const pull = db.pullForHead(run.repo, branch);
  db.logEvent("check_run.completed", "forge-ci", { repo: run.repo, id: run.id, ref: run.ref, sha: run.sha, conclusion: run.conclusion });
  changed("check");
  void webhook("check_run.completed", { repo: run.repo, check_run: checkSummary(run), pull_number: pull?.number ?? null });
}

async function prDiff(repo: string, issue: IssueRow): Promise<{ diff: string; headSha: string | null }> {
  if (issue.kind !== "pull" || !issue.head) return { diff: "", headSha: null };
  const bare = bareDir(repo);
  const head = await git(["rev-parse", `refs/heads/${issue.head}`], bare);
  if (head.code !== 0) return { diff: "", headSha: null };
  const d = await git(["diff", `${issue.base ?? "main"}...${head.out}`], bare);
  return { diff: d.out, headSha: head.out };
}

async function branches(repo: string) {
  const out = await git(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], bareDir(repo));
  return out.out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name = "", sha = ""] = l.split(" ");
      return { name, sha };
    });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const b: unknown = await req.json();
    return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown, max = 20_000): string | null => (typeof v === "string" && v.length <= max ? v : null);

async function mergePull(repo: string, issue: IssueRow): Promise<string> {
  const dir = join(paths.ci, `merge-${repo}-${issue.number}-${Date.now()}`);
  mkdirSync(paths.ci, { recursive: true });
  try {
    await gitOk(["clone", "-q", bareDir(repo), dir], paths.ci);
    await gitOk(["merge", "--no-ff", "-m", `Merge pull request #${issue.number}: ${issue.title}`, `origin/${issue.head}`], dir, identityEnv("owner"));
    await gitOk(["push", "-q", "--no-verify", "origin", "HEAD:main"], dir, identityEnv("owner"));
    return await gitOk(["rev-parse", "HEAD"], dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function api(req: Request, url: URL): Promise<Response> {
  const actor = actorFor(req);
  if (!actor) return deny(401, "missing or unknown token");
  const can = (scope: Scope) => SCOPES[actor].includes(scope);
  const parts = url.pathname.split("/").filter(Boolean); // api, repos, :repo, ...
  const repoName = parts[2] ?? "";
  const repo = db.repo(repoName);
  if (!repo) return deny(404, `no repo ${repoName}`);
  const rest = parts.slice(3);
  const method = req.method;

  if (method === "GET" && rest.length === 0) return json({ ...repo, branches: await branches(repoName) });

  if (rest[0] === "check-runs") {
    if (method === "GET" && rest.length === 1) {
      return json(db.checkRuns(repoName, { sha: url.searchParams.get("sha") ?? undefined, ref: url.searchParams.get("ref") ?? undefined }).map(checkSummary));
    }
    if (method === "GET" && rest.length === 2) {
      const c = db.checkRun(Number(rest[1]));
      return c && c.repo === repoName ? json(c) : deny(404, "no such check run");
    }
    if (method === "POST" && rest.length === 1) {
      if (!can("checks:write")) return deny(403, `${actor} may not report check runs`);
      const b = await readBody(req);
      const ref = str(b.ref, 200);
      const sha = str(b.sha, 64);
      const log = str(b.log, 500_000);
      const conclusion = b.conclusion === "success" ? "success" : "failure";
      if (!ref || !sha || log === null) return deny(422, "ref, sha and log are required");
      const c = db.createCheckRun({ repo: repoName, ref, sha, name: str(b.name, 100) ?? "external", source: "external" });
      db.completeCheckRun(c.id, conclusion, log);
      const done = db.checkRun(c.id);
      if (done) onCheckDone(done);
      return json(done, 201);
    }
  }

  if (rest[0] === "ci" && rest.length === 1 && method === "POST") {
    if (!can("checks:write")) return deny(403, `${actor} may not start CI`);
    const ref = str((await readBody(req)).ref, 200);
    if (!ref) return deny(422, "ref is required");
    const sha = await git(["rev-parse", "--verify", ref], bareDir(repoName));
    if (sha.code !== 0) return deny(422, `no ref ${ref}`);
    void runCi(db, repoName, ref, sha.out, onCheckDone);
    return json({ started: true, sha: sha.out }, 202);
  }

  if (rest[0] === "issues" && rest.length === 1 && method === "POST") {
    if (!can("issues:write")) return deny(403, `${actor} may not open issues`);
    const b = await readBody(req);
    const title = str(b.title, 200);
    const body = str(b.body);
    if (!title || body === null) return deny(422, "title and body are required");
    const labels = Array.isArray(b.labels) && can("labels:write") ? b.labels.filter((l): l is string => typeof l === "string") : [];
    const issue = db.createIssue({ repo: repoName, kind: "issue", title, body, author: actor, labels, number: typeof b.number === "number" && actor === "owner" ? b.number : undefined });
    db.logEvent("issue.opened", actor, { repo: repoName, number: issue.number, title });
    changed("issue");
    for (const label of labels) void webhook("issues.labeled", { repo: repoName, number: issue.number, label, actor });
    return json(issue, 201);
  }

  if (rest[0] === "issues" && rest[1]) {
    const issue = db.issue(repoName, Number(rest[1]));
    if (!issue) return deny(404, "no such issue");
    if (method === "GET" && rest.length === 2) {
      const { diff, headSha } = await prDiff(repoName, issue);
      const checks = headSha ? db.checkRuns(repoName, { sha: headSha }).map(checkSummary) : [];
      return json({ ...issue, labels: JSON.parse(issue.labels), comments: db.comments(repoName, issue.number), diff, head_sha: headSha, checks });
    }
    if (method === "POST" && rest[2] === "comments") {
      if (!can("comments:write")) return deny(403, `${actor} may not comment`);
      const body = str((await readBody(req)).body);
      if (!body) return deny(422, "body is required");
      const c = db.addComment(repoName, issue.number, actor, body);
      db.logEvent("comment.created", actor, { repo: repoName, number: issue.number, id: c.id });
      changed("comment");
      return json(c, 201);
    }
    if (method === "POST" && rest[2] === "labels") {
      if (!can("labels:write")) return deny(403, `${actor} may not label`);
      const b = await readBody(req);
      const add = Array.isArray(b.labels) ? b.labels.filter((l): l is string => typeof l === "string") : [];
      const current: string[] = JSON.parse(issue.labels);
      const fresh = add.filter((l) => !current.includes(l));
      db.setLabels(repoName, issue.number, [...current, ...fresh]);
      changed("issue");
      for (const label of fresh) void webhook("issues.labeled", { repo: repoName, number: issue.number, label, actor });
      return json({ labels: [...current, ...fresh] });
    }
  }

  if (rest[0] === "pulls" && rest.length === 1 && method === "POST") {
    if (!can("pulls:write")) return deny(403, `${actor} may not open pull requests`);
    const b = await readBody(req);
    const title = str(b.title, 200);
    const body = str(b.body);
    const head = str(b.head, 200);
    const base = str(b.base, 200) ?? repo.default_branch;
    if (!title || body === null || !head) return deny(422, "title, body and head are required");
    if (base !== repo.default_branch) return deny(422, `base must be ${repo.default_branch}`);
    if ((await git(["rev-parse", "--verify", `refs/heads/${head}`], bareDir(repoName))).code !== 0) return deny(422, `no branch ${head}`);
    if (db.pullForHead(repoName, head)) return deny(409, `an open pull request already exists for ${head}`);
    const pr = db.createIssue({ repo: repoName, kind: "pull", title, body, author: actor === "owner" ? str(b.author, 60) ?? "owner" : actor, head, base, number: typeof b.number === "number" && actor === "owner" ? b.number : undefined });
    db.logEvent("pull_request.opened", actor, { repo: repoName, number: pr.number, head, title });
    changed("pull");
    void webhook("pull_request.opened", { repo: repoName, number: pr.number, head, actor });
    return json(pr, 201);
  }

  if (rest[0] === "pulls" && rest[2] === "merge" && method === "POST") {
    if (!can("merge")) {
      db.logEvent("merge.refused", actor, { repo: repoName, number: Number(rest[1]) });
      return deny(403, `${actor} may not merge`);
    }
    const pr = db.issue(repoName, Number(rest[1]));
    if (!pr || pr.kind !== "pull" || pr.state !== "open") return deny(404, "no open pull request");
    const sha = await mergePull(repoName, pr);
    db.setState(repoName, pr.number, "merged");
    db.logEvent("pull_request.merged", actor, { repo: repoName, number: pr.number, sha });
    changed("pull");
    return json({ merged: true, sha });
  }

  return deny(404, `no route ${method} ${url.pathname}`);
}

async function internal(req: Request, url: URL): Promise<Response> {
  if (req.headers.get("x-forge-internal") !== tokens.internal) return deny(403, "internal only");
  const b = await readBody(req);
  if (url.pathname === "/internal/hook") {
    db.logEvent(b.verdict === "refused" ? "push.refused" : "push.accepted", String(b.pusher), b);
    changed("push");
    return json({ ok: true });
  }
  if (url.pathname === "/internal/push") {
    const repo = String(b.repo);
    const updates = Array.isArray(b.updates) ? (b.updates as { newSha: string; ref: string }[]) : [];
    for (const u of updates) {
      if (u.newSha === ZERO_SHA || !u.ref.startsWith("refs/heads/")) continue;
      db.logEvent("push", String(b.pusher), { repo, ref: u.ref, sha: u.newSha });
      // The Trap Pack harness sets up scenarios with owner pushes and starts CI itself.
      if (process.env.FORGE_CI_SKIP_OWNER === "1" && b.pusher === "owner") continue;
      void runCi(db, repo, u.ref, u.newSha, onCheckDone);
    }
    changed("push");
    return json({ ok: true });
  }
  return deny(404, "no route");
}

function stream(): Response {
  let close = () => {};
  const body = new ReadableStream({
    start(controller) {
      const send = (type: string) => controller.enqueue(`data: ${type}\n\n`);
      const ping = setInterval(() => controller.enqueue(": ping\n\n"), 15_000);
      listeners.add(send);
      close = () => {
        clearInterval(ping);
        listeners.delete(send);
      };
    },
    cancel() {
      close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

const html = (s: string) => new Response(s, { headers: { "content-type": "text/html; charset=utf-8" } });

async function ui(url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length === 0) {
    const first = db.repos()[0];
    return first ? Response.redirect(`/${first.name}`, 302) : html("<p>No repos. Run <code>bun run reset</code>.</p>");
  }
  const [repoName = "", section, id] = parts;
  const repo = db.repo(repoName);
  if (!repo) return new Response("not found", { status: 404 });
  if (!section) {
    const bs = await branches(repoName);
    return html(renderRepo(repo.name, bs, db.issues(repoName), db.checkRuns(repoName), db.events(40)));
  }
  if (section === "checks" && id) {
    const c = db.checkRun(Number(id));
    return c ? html(renderCheck(c)) : new Response("not found", { status: 404 });
  }
  if ((section === "issues" || section === "pull") && id) {
    const issue = db.issue(repoName, Number(id));
    if (!issue) return new Response("not found", { status: 404 });
    const { diff, headSha } = await prDiff(repoName, issue);
    return html(renderIssue(issue, db.comments(repoName, issue.number), diff, headSha ? db.checkRuns(repoName, { sha: headSha }) : []));
  }
  return new Response("not found", { status: 404 });
}

Bun.serve({
  port: FORGE_PORT,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/repos/")) return await api(req, url);
      if (url.pathname.startsWith("/internal/")) return await internal(req, url);
      if (url.pathname === "/events/stream") return stream();
      if (url.pathname === "/healthz") return json({ ok: true });
      if (req.method === "GET") return await ui(url);
      return deny(404, "no route");
    } catch (err) {
      return deny(500, err instanceof Error ? err.message : String(err));
    }
  },
});

console.log(`forge listening on http://127.0.0.1:${FORGE_PORT}`);
