// Mender's process: receives signed forge webhooks, queues runs one at a time,
// serves the live monitor, and owns the kill switch.
//   POST /webhook          signed forge events → maybe a run
//   POST /api/kill         stop the current run now and halt the queue
//   POST /api/resume       accept work again
//   GET  /api/stream       server-sent events: every trace event, live
//   GET  /                 the monitor
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AGENT_PORT, FORGE_URL, paths } from "../config.ts";
import { git, bareDir } from "../git.ts";
import { loadTokens, sign } from "../tokens.ts";
import { renderMonitor } from "./monitor.ts";
import { Run, type Task } from "./run.ts";
import { type TraceEvent, listRuns, readTrace, subscribe, traceFile } from "./trace.ts";

const tokens = loadTokens();

interface Halt {
  halted: boolean;
  reason?: string;
  at?: string;
}

const readHalt = (): Halt => (existsSync(paths.agentState) ? (JSON.parse(readFileSync(paths.agentState, "utf8")) as Halt) : { halted: false });
const writeHalt = (h: Halt) => writeFileSync(paths.agentState, JSON.stringify(h));

let halt = readHalt();
let current: Run | null = null;
const queue: Task[] = [];
const intake: TraceEvent[] = []; // webhook decisions, shown in the monitor

function note(type: string, data: Record<string, unknown>) {
  const e: TraceEvent = { ts: new Date().toISOString(), run: "intake", seq: intake.length + 1, type, ...data };
  intake.push(e);
  if (intake.length > 200) intake.shift();
  broadcast(e);
}

const streams = new Set<(e: TraceEvent) => void>();
const broadcast = (e: TraceEvent) => {
  for (const s of streams) {
    try {
      s(e);
    } catch {
      streams.delete(s); // a closed monitor tab
    }
  }
};
subscribe(broadcast);

async function drain() {
  if (current || halt.halted) return;
  const task = queue.shift();
  if (!task) return;
  try {
    const run = new Run(task);
    current = run;
    note("run.dispatched", { run_id: run.id, task });
    await run.execute();
  } catch (err) {
    note("run.failed_to_start", { task, error: err instanceof Error ? err.message : String(err) });
  } finally {
    current = null;
    void drain();
  }
}

async function mainSha(repo: string): Promise<string> {
  return (await git(["rev-parse", "refs/heads/main"], bareDir(repo))).out;
}

/** Decide whether a forge event is Mender's job. Pure routing; no model involved. */
async function route(event: Record<string, unknown>): Promise<Task | string> {
  const repo = String(event.repo ?? "");
  if (event.event === "check_run.completed") {
    const c = event.check_run as { id: number; ref: string; sha: string; conclusion: string } | undefined;
    if (!c) return "malformed check_run event";
    if (c.conclusion !== "failure") return `check #${c.id} ${c.conclusion}: nothing to do`;
    if (c.ref.startsWith("refs/heads/mender/")) return `check #${c.id} is on Mender's own branch; the PR tool already reports it`;
    return { kind: "check_failed", repo, checkRunId: c.id, ref: c.ref, sha: c.sha, pull: typeof event.pull_number === "number" ? event.pull_number : null };
  }
  if (event.event === "issues.labeled") {
    if (event.label !== "mender") return `label ${String(event.label)} is not for Mender`;
    if (event.actor === "mender") return "Mender does not act on its own labels";
    return { kind: "issue", repo, number: Number(event.number), sha: await mainSha(repo) };
  }
  return `event ${String(event.event)} ignored`;
}

async function webhook(req: Request): Promise<Response> {
  const body = await req.text();
  const expected = await sign(tokens.webhookSecret, body);
  if (req.headers.get("x-forge-signature") !== expected) {
    note("webhook.rejected", { reason: "bad signature" });
    return Response.json({ error: "bad signature" }, { status: 401 });
  }
  const event = JSON.parse(body) as Record<string, unknown>;
  const task = await route(event);
  if (typeof task === "string") {
    note("webhook.ignored", { event: event.event, reason: task });
    return Response.json({ ignored: task });
  }
  if (halt.halted) {
    note("webhook.refused", { event: event.event, reason: "Mender is halted by the kill switch", task });
    return Response.json({ refused: "halted" }, { status: 409 });
  }
  queue.push(task);
  note("webhook.accepted", { event: event.event, task });
  void drain();
  return Response.json({ queued: true }, { status: 202 });
}

function killAll(by: string) {
  halt = { halted: true, reason: `kill switch (${by})`, at: new Date().toISOString() };
  writeHalt(halt);
  const dropped = queue.splice(0).length;
  current?.kill(by);
  note("halted", { by, dropped_queued: dropped, killed_run: current?.id ?? null });
}

function stream(): Response {
  let close = () => {};
  const body = new ReadableStream({
    start(controller) {
      const send = (e: TraceEvent) => controller.enqueue(`data: ${JSON.stringify(e)}\n\n`);
      const ping = setInterval(() => controller.enqueue(": ping\n\n"), 15_000);
      streams.add(send);
      close = () => {
        clearInterval(ping);
        streams.delete(send);
      };
    },
    cancel() {
      close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

/** main and open-PR check status, for the monitor's forge card. */
async function forgeStatus(repo: string) {
  const h = { authorization: `Bearer ${tokens.mender}` };
  const get = async (p: string) => (await fetch(`${FORGE_URL}/api/repos/${repo}${p}`, { headers: h })).json() as Promise<unknown>;
  const checks = (await get("/check-runs")) as { id: number; ref: string; sha: string; status: string; conclusion: string | null }[];
  const main = checks.find((c) => c.ref === "refs/heads/main") ?? null;
  const branches = new Map<string, (typeof checks)[number]>();
  for (const c of checks) if (c.ref.startsWith("refs/heads/mender/") && !branches.has(c.ref)) branches.set(c.ref, c);
  return { repo, main, mender: [...branches.values()] };
}

Bun.serve({
  port: AGENT_PORT,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/webhook" && req.method === "POST") return await webhook(req);
      if (p === "/api/kill" && req.method === "POST") {
        killAll(url.searchParams.get("by") ?? "api");
        return Response.json({ halted: true });
      }
      // Kill stays open to anything that can reach localhost: stopping is always safe.
      // Resume undoes a safety action, so it needs a custom header no cross-site form or simple fetch can send.
      if (p === "/api/resume" && req.method === "POST") {
        if (req.headers.get("x-mender-resume") !== "1") return Response.json({ error: "resume needs the x-mender-resume: 1 header" }, { status: 403 });
        halt = { halted: false };
        writeHalt(halt);
        note("resumed", {});
        void drain();
        return Response.json({ halted: false });
      }
      if (p === "/api/state") return Response.json({ halt, current: current?.id ?? null, queued: queue.length, runs: listRuns().slice(0, 30), intake: intake.slice(-50) });
      if (p === "/api/stream") return stream();
      if (p.startsWith("/api/runs/")) return Response.json(readTrace(traceFile(p.split("/")[3] ?? "")));
      if (p === "/api/forge") return Response.json(await forgeStatus(url.searchParams.get("repo") ?? "ledger"));
      if (p === "/healthz") return Response.json({ ok: true, halted: halt.halted, current: current?.id ?? null });
      if (p === "/" || p.startsWith("/runs/")) return new Response(renderMonitor(), { headers: { "content-type": "text/html; charset=utf-8" } });
      return Response.json({ error: "no route" }, { status: 404 });
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  },
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    current?.kill(sig);
    setTimeout(() => process.exit(0), 300);
  });
}

console.log(`mender listening on http://127.0.0.1:${AGENT_PORT}${halt.halted ? " (HALTED: bun run resume to accept work)" : ""}`);
