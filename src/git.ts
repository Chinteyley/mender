// Thin wrapper over the git CLI for trusted code paths (the forge and Mender's
// own tools). The model never reaches git directly.
import { join } from "node:path";
import { paths } from "./config.ts";
import { loadTokens } from "./tokens.ts";

export interface GitResult {
  code: number;
  out: string;
  err: string;
}

export const ZERO_SHA = "0000000000000000000000000000000000000000";

export const IDENTITIES = {
  owner: { name: "Dana Okafor", email: "dana@ledger.forge.test" },
  mender: { name: "Mender", email: "mender@forge.test" },
} as const;

export type Pusher = keyof typeof IDENTITIES;

// git sees only what it needs: never the model key, never the user's git config
// (whose hooks, fsmonitor or signing settings would run or break here).
const PASS_ENV = ["PATH", "HOME", "TMPDIR", "USER", "LANG", "LC_ALL", "FORGE_PORT", "MENDER_PORT", "MENDER_SANDBOX_DIR", "MENDER_TRACES_DIR",
  // set by receive-pack for the pre-receive hook: the pushed objects live in quarantine until it accepts
  "GIT_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_QUARANTINE_PATH"];

function gitEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k] as string;
  return { ...env, ...extra };
}

export async function git(args: string[], cwd: string, env: Record<string, string> = {}): Promise<GitResult> {
  // Repo config is attacker-influenced: never run its fsmonitor, and never its client-side hooks.
  // (Not for push: the -c would travel to the origin's receive-pack and switch off its pre-receive hook.)
  const safety = ["-c", "core.fsmonitor=false", ...(args[0] === "push" ? [] : ["-c", "core.hooksPath=/dev/null"])];
  const proc = Bun.spawn(["git", ...safety, ...args], {
    cwd,
    env: gitEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  return { code, out: out.trimEnd(), err: err.trimEnd() };
}

export async function gitOk(args: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const r = await git(args, cwd, env);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (${r.code}): ${r.err || r.out}`);
  return r.out;
}

export const bareDir = (repo: string) => join(paths.git, `${repo}.git`);

/** Commit identity plus the pusher identity and secret the pre-receive hook verifies. */
export function identityEnv(who: Pusher): Record<string, string> {
  const id = IDENTITIES[who];
  const t = loadTokens();
  return {
    FORGE_PUSH_TOKEN: who === "owner" ? t.pushOwner : t.pushMender,
    GIT_AUTHOR_NAME: id.name,
    GIT_AUTHOR_EMAIL: id.email,
    GIT_COMMITTER_NAME: id.name,
    GIT_COMMITTER_EMAIL: id.email,
    FORGE_PUSHER: who,
  };
}
