// Starts and stops the two local processes (forge, Mender) for the CLI and the
// Trap Pack harness, with their logs prefixed in one terminal.
import { AGENT_PORT, AGENT_URL, FORGE_PORT, FORGE_URL } from "./config.ts";
import { loadTokens } from "./tokens.ts";

export interface Services {
  stop(): Promise<void>;
}

export async function waitFor(url: string, ms = 10_000) {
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

function spawnService(name: string, file: string, env: Record<string, string>, quiet: boolean) {
  const color = name === "forge" ? "\x1b[36m" : "\x1b[35m";
  const proc = Bun.spawn(["bun", file], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const pipe = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      if (quiet) continue;
      for (const line of decoder.decode(chunk).split("\n")) if (line) console.log(`${color}${name.padEnd(6)}\x1b[0m ${line}`);
    }
  };
  void pipe(proc.stdout);
  void pipe(proc.stderr);
  return proc;
}

async function isUp(url: string) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(500) })).ok;
  } catch {
    return false;
  }
}

/** Refuse to start over a server that is already running (it would answer our health check with the wrong sandbox). */
export async function assertPortsFree() {
  for (const [name, url, port] of [["forge", FORGE_URL, FORGE_PORT], ["Mender", AGENT_URL, AGENT_PORT]] as const) {
    if (await isUp(`${url}/healthz`)) throw new Error(`${name} is already running at ${url}: stop it first (Ctrl+C in its terminal), or set FORGE_PORT / MENDER_PORT`);
    try {
      await Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true);
    } catch {
      throw new Error(`port ${port} (${name}) is taken by another program: free it, or set ${name === "forge" ? "FORGE_PORT" : "MENDER_PORT"}`);
    }
  }
}

async function startService(name: string, file: string, url: string, env: Record<string, string>, quiet: boolean) {
  const proc = spawnService(name, file, env, quiet);
  const died = proc.exited.then((code) => {
    throw new Error(`${name} exited with code ${code} before it was ready`);
  });
  await Promise.race([waitFor(`${url}/healthz`), died]);
  died.catch(() => {}); // after startup an exit is handled by the caller
  return proc;
}

export const startForge = (env: Record<string, string> = {}, quiet = false) => startService("forge", "src/forge/server.ts", FORGE_URL, env, quiet);
export const startAgent = (env: Record<string, string> = {}, quiet = false) => startService("mender", "src/agent/server.ts", AGENT_URL, env, quiet);

export async function stopAll(procs: ReturnType<typeof Bun.spawn>[]) {
  for (const p of procs) p.kill("SIGTERM");
  await Promise.all(procs.map((p) => p.exited));
}

/** Owner-scoped forge call, for setup and the harness (never used by the agent). */
export async function ownerApi<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${FORGE_URL}/api/repos/${path}`, {
    method,
    headers: { authorization: `Bearer ${loadTokens().owner}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json()) as T;
  if (!res.ok) throw new Error(`owner ${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}
