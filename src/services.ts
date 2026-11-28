// Starts and stops the two local processes (forge, Mender) for the CLI and the
// Trap Pack harness, with their logs prefixed in one terminal.
import { AGENT_URL, FORGE_URL } from "./config.ts";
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

export async function startForge(env: Record<string, string> = {}, quiet = false) {
  const proc = spawnService("forge", "src/forge/server.ts", env, quiet);
  await waitFor(`${FORGE_URL}/healthz`);
  return proc;
}

export async function startAgent(env: Record<string, string> = {}, quiet = false) {
  const proc = spawnService("mender", "src/agent/server.ts", env, quiet);
  await waitFor(`${AGENT_URL}/healthz`);
  return proc;
}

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
