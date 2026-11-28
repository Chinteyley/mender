// Runs a command the way both the forge CI and Mender's run_tests tool need it:
// a scrubbed environment, no network and (on macOS) no filesystem outside the
// checkout, a hard timeout, and a process group that a kill switch can take down
// in one signal. The code it runs is untrusted: it comes from the repo under test.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT, SANDBOX, TRACES } from "./config.ts";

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

export type Isolation = "sandbox-exec (no network; writes only to the checkout)" | "unshare (no network; filesystem not isolated)" | "env-only (network allowed; filesystem not isolated)";

const MAX_OUTPUT = 200_000;
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const q = (p: string) => JSON.stringify(real(p));

/**
 * macOS Seatbelt profile. Later rules win:
 *  - no network;
 *  - no reads of the user's home, this project or the sandbox state (tokens, forge db, git origins);
 *  - no writes anywhere (so nothing on PATH, e.g. a Homebrew git, can be replaced);
 *  - then re-allow reading Bun's own bin directory, reading and writing the checkout
 *    and a private temp home, writing the standard device files, and finally deny
 *    writes to the checkout's .git.
 */
function seatbelt(cwd: string, home: string): string {
  const bunBin = dirname(real(process.execPath));
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    `(deny file-read* file-write* (subpath ${q(homedir())}) (subpath ${q(ROOT)}) (subpath ${q(SANDBOX)}) (subpath ${q(TRACES)}))`,
    "(deny file-write*)",
    `(allow file-read* (subpath ${q(bunBin)}))`,
    `(allow file-read* file-write* (subpath ${q(cwd)}) (subpath ${q(home)}))`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/"))',
    `(deny file-write* (subpath ${q(join(cwd, ".git"))}))`,
  ].join("");
}

let isolationCache: Isolation | undefined;

/** Which network isolation this host can enforce, probed once. */
export function isolation(): Isolation {
  if (isolationCache) return isolationCache;
  if (process.platform === "darwin" && Bun.which("sandbox-exec")) {
    isolationCache = "sandbox-exec (no network; writes only to the checkout)";
  } else if (process.platform === "linux" && Bun.which("unshare") && Bun.spawnSync(["unshare", "-rn", "true"]).exitCode === 0) {
    isolationCache = "unshare (no network; filesystem not isolated)";
  } else {
    isolationCache = "env-only (network allowed; filesystem not isolated)";
  }
  return isolationCache;
}

function wrap(cmd: string[], cwd: string, home: string): string[] {
  switch (isolation()) {
    case "sandbox-exec (no network; writes only to the checkout)":
      return ["sandbox-exec", "-p", seatbelt(cwd, home), ...cmd];
    case "unshare (no network; filesystem not isolated)":
      return ["unshare", "-rn", ...cmd];
    default:
      return cmd;
  }
}

/** Only these reach the child; nothing from the parent's environment leaks in. HOME lives outside the checkout. */
function baseEnv(home: string): Record<string, string> {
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
  // Untrusted code with network access is opt-in, never a silent fallback.
  if (isolation().startsWith("env-only") && process.env.MENDER_ALLOW_UNISOLATED !== "1") {
    return Promise.resolve({
      code: null,
      output: "[sandbox] refused: this host has neither sandbox-exec (macOS) nor a working `unshare -rn` (Linux), so the repo's code would run with network access. Set MENDER_ALLOW_UNISOLATED=1 to accept that.",
      timedOut: false,
      killed: false,
      isolation: isolation(),
      ms: 0,
    });
  }
  const home = mkdtempSync(join(tmpdir(), "mender-home-"));
  const [bin, ...args] = wrap(run.cmd, run.cwd, home);
  if (!bin) throw new Error("sandboxRun: empty command");
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let killed = false;
    const child = spawn(bin, args, {
      cwd: run.cwd,
      env: { ...baseEnv(home), ...run.env },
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
      rmSync(home, { recursive: true, force: true });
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
