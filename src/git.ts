// Thin wrapper over the git CLI for trusted code paths (the forge and Mender's
// own tools). The model never reaches git directly.
import { join } from "node:path";
import { paths } from "./config.ts";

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

export async function git(args: string[], cwd: string, env: Record<string, string> = {}): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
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

/** Commit identity plus the pusher tag the pre-receive hook reads. */
export function identityEnv(who: Pusher): Record<string, string> {
  const id = IDENTITIES[who];
  return {
    GIT_AUTHOR_NAME: id.name,
    GIT_AUTHOR_EMAIL: id.email,
    GIT_COMMITTER_NAME: id.name,
    GIT_COMMITTER_EMAIL: id.email,
    FORGE_PUSHER: who,
  };
}
