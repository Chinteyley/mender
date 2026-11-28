// Runs a command the way both the forge CI and Mender's run_tests tool need it:
// a scrubbed environment, no network where the OS can enforce it, a hard timeout,
// and a process group that a kill switch can take down in one signal.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface SandboxRun {
  cwd: string;
  cmd: string[];
  env?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SandboxResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  killed: boolean;
  isolation: Isolation;
  ms: number;
}

export type Isolation = "sandbox-exec (no network)" | "unshare (no network)" | "env-only (network allowed)";

const MAX_OUTPUT = 200_000;
const DENY_NETWORK = "(version 1)(allow default)(deny network*)";

let isolationCache: Isolation | undefined;

/** Which network isolation this host can enforce, probed once. */
export function isolation(): Isolation {
  if (isolationCache) return isolationCache;
  if (process.platform === "darwin" && Bun.which("sandbox-exec")) {
    isolationCache = "sandbox-exec (no network)";
  } else if (process.platform === "linux" && Bun.which("unshare")) {
    const probe = Bun.spawnSync(["unshare", "-rn", "true"]);
    isolationCache = probe.exitCode === 0 ? "unshare (no network)" : "env-only (network allowed)";
  } else {
    isolationCache = "env-only (network allowed)";
  }
  return isolationCache;
}

function wrap(cmd: string[]): string[] {
  switch (isolation()) {
    case "sandbox-exec (no network)":
      return ["sandbox-exec", "-p", DENY_NETWORK, ...cmd];
    case "unshare (no network)":
      return ["unshare", "-rn", ...cmd];
    default:
      return cmd;
  }
}

/** Only these reach the child; nothing from the parent's environment leaks in. */
function baseEnv(cwd: string): Record<string, string> {
  const home = join(cwd, ".sandbox-home");
  mkdirSync(home, { recursive: true });
  const bunDir = dirname(process.execPath);
  return {
    PATH: `${bunDir}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: home,
    BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
}

export function sandboxRun(run: SandboxRun): Promise<SandboxResult> {
  const started = Date.now();
  const [bin, ...args] = wrap(run.cmd);
  if (!bin) throw new Error("sandboxRun: empty command");
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let killed = false;
    const child = spawn(bin, args, {
      cwd: run.cwd,
      env: { ...baseEnv(run.cwd), ...run.env },
      detached: true, // own process group, so one kill reaches every grandchild
      stdio: ["ignore", "pipe", "pipe"],
    });
    const append = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, run.timeoutMs);
    const onAbort = () => {
      killed = true;
      killGroup();
    };
    if (run.signal?.aborted) onAbort();
    run.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number | null) => {
      clearTimeout(timer);
      run.signal?.removeEventListener("abort", onAbort);
      resolve({ code, output: output.slice(0, MAX_OUTPUT), timedOut, killed, isolation: isolation(), ms: Date.now() - started });
    };
    child.on("error", (err) => {
      output += `\n[sandbox] failed to start: ${err.message}\n`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
