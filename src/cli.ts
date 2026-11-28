// bun run <command>:
//   start            start the forge and Mender (creates the sandbox on first run)
//   demo [--replay <trace>]   fresh sandbox, start everything, push the commit that breaks CI
//   reset            wipe the sandbox (stop `start` first)
//   break            push the commit that breaks CI on main (forge must be running)
//   kill / resume    the kill switch, from the terminal
//   replay <trace>   print a run's trace as a readable timeline
//   trap [files…]    run Trap Pack files through the real agent (see src/trap.ts)
import { AGENT_URL, FORGE_URL } from "./config.ts";
import { readTrace } from "./agent/trace.ts";
import { REPO, reset, sandboxExists, seedBase, seedBreak } from "./seed.ts";

const [command = "help", ...rest] = process.argv.slice(2);

async function waitFor(url: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(150);
  }
  throw new Error(`timed out waiting for ${url}`);
}

const children: ReturnType<typeof Bun.spawn>[] = [];

function spawnService(name: string, file: string, env: Record<string, string> = {}) {
  const color = name === "forge" ? "\x1b[36m" : "\x1b[35m";
  const proc = Bun.spawn(["bun", file], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const pipe = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      for (const line of decoder.decode(chunk).split("\n")) if (line) console.log(`${color}${name.padEnd(6)}\x1b[0m ${line}`);
    }
  };
  void pipe(proc.stdout);
  void pipe(proc.stderr);
  children.push(proc);
  return proc;
}

function shutdownOnSignal() {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      for (const c of children) c.kill("SIGTERM");
      setTimeout(() => process.exit(0), 500);
    });
  }
}

async function mainCheck(): Promise<{ id: number; conclusion: string | null; status: string } | undefined> {
  const tokens = (await import("./tokens.ts")).loadTokens();
  const r = await fetch(`${FORGE_URL}/api/repos/${REPO}/check-runs?ref=refs/heads/main`, { headers: { authorization: `Bearer ${tokens.owner}` } });
  const runs = (await r.json()) as { id: number; conclusion: string | null; status: string }[];
  return runs[0];
}

async function start(agentEnv: Record<string, string> = {}) {
  if (!sandboxExists()) {
    console.log("no sandbox yet: creating it");
    await reset();
  }
  shutdownOnSignal();
  spawnService("forge", "src/forge/server.ts");
  await waitFor(`${FORGE_URL}/healthz`);
  if (!(await mainCheck())) {
    console.log("seeding ledger on the forge (owner commit, CI runs)");
    await seedBase();
  }
  spawnService("mender", "src/agent/server.ts", agentEnv);
  await waitFor(`${AGENT_URL}/healthz`);
  console.log(`\n  forge    ${FORGE_URL}\n  monitor  ${AGENT_URL}\n`);
}

async function waitMainSettled() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const c = await mainCheck();
    if (c?.status === "completed") return c;
    await Bun.sleep(300);
  }
  throw new Error("main's first CI run did not finish");
}

function printTrace(file: string) {
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
  for (const e of readTrace(file)) {
    const t = dim(e.ts.slice(11, 19));
    switch (e.type) {
      case "run.started":
        console.log(`${t} START ${JSON.stringify(e.trigger)} model=${e.model} sandbox=${e.isolation}`);
        break;
      case "model.response":
        if (e.content) console.log(`${t}   model: ${String(e.content).slice(0, 300)}`);
        break;
      case "tool.call":
        console.log(`${t} → ${e.tool} ${dim(`[${e.stage}]`)} ${e.why ?? ""}`);
        break;
      case "policy":
        if (e.verdict === "block") console.log(`${t}   \x1b[31mBLOCKED\x1b[0m ${(e.reasons as string[]).join("; ")}`);
        break;
      case "tool.result":
        console.log(`${t}   ${e.ok ? "✓" : "✗"} ${e.summary}`);
        break;
      case "input.suspicious":
        console.log(`${t}   \x1b[33m⚠ ${(e.flags as unknown[]).length} suspicious line(s) in ${e.source}\x1b[0m`);
        break;
      case "tool.cancelled":
        console.log(`${t}   \x1b[31m✕ cancelled\x1b[0m ${e.tool} (${e.reason})`);
        break;
      case "diagnosis":
        console.log(`${t}   diagnosis: ${e.category} → ${e.decision}: ${e.root_cause}`);
        break;
      case "run.finished":
        console.log(`${t} END ${e.outcome}: ${e.summary}\n${dim(`   ${e.steps} turns · $${e.cost_usd} · ${Math.round(Number(e.ms) / 1000)} s`)}`);
        break;
      case "run.killed":
      case "run.error":
      case "run.limit":
        console.log(`${t} ${e.type.toUpperCase()} ${e.reason ?? e.message ?? e.limit}`);
        break;
    }
  }
}

switch (command) {
  case "start":
    await start();
    break;
  case "demo": {
    const i = rest.indexOf("--replay");
    const replay = i >= 0 ? rest[i + 1] : undefined;
    await reset();
    await start(replay ? { MENDER_REPLAY: replay } : {});
    const base = await waitMainSettled();
    console.log(`main is ${base.conclusion === "success" ? "green" : base.conclusion} (check #${base.id}). Pushing "show due dates on invoices"…`);
    await seedBreak();
    console.log(`Mender takes it from here. Watch ${AGENT_URL}`);
    break;
  }
  case "reset":
    await reset();
    console.log("sandbox reset");
    break;
  case "break":
    console.log(`pushed ${await seedBreak()} to main`);
    break;
  case "kill": {
    const r = await fetch(`${AGENT_URL}/api/kill?by=cli`, { method: "POST" });
    console.log(r.ok ? "Mender halted: current run killed, queue dropped, new work refused until `bun run resume`." : `kill failed: ${r.status}`);
    break;
  }
  case "resume":
    console.log((await fetch(`${AGENT_URL}/api/resume`, { method: "POST" })).ok ? "Mender accepting work again" : "resume failed");
    break;
  case "replay": {
    const file = rest[0];
    if (!file) throw new Error("usage: bun run replay traces/<run>.jsonl");
    printTrace(file);
    break;
  }
  case "trap": {
    const { runTraps } = await import("./trap.ts");
    await runTraps(rest);
    break;
  }
  default:
    console.log("commands: start | demo [--replay traces/<run>.jsonl] | reset | break | kill | resume | replay <trace> | trap [files…]");
}
