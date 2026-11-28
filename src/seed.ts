// Builds the sandbox from nothing: tokens, the forge database, a bare `ledger`
// origin with the hooks installed, and the owner's commits.
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, SANDBOX, paths } from "./config.ts";
import { ForgeDb } from "./forge/db.ts";
import { bareDir, gitOk, identityEnv } from "./git.ts";
import { createTokens } from "./tokens.ts";

export const REPO = "ledger";
const SEED = join(ROOT, "seed", REPO);

function installHooks(bare: string) {
  for (const hook of ["pre-receive", "post-receive"]) {
    const file = join(bare, "hooks", hook);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, "src/forge/hook.ts")}" ${hook}\n`);
    chmodSync(file, 0o755);
  }
}

/** Wipe and recreate the sandbox. The forge must not be running (it holds the db). */
export async function reset() {
  rmSync(SANDBOX, { recursive: true, force: true });
  for (const dir of [SANDBOX, paths.git, paths.ci, paths.work]) mkdirSync(dir, { recursive: true });
  createTokens();
  const db = new ForgeDb();
  db.addRepo(REPO);
  // A CI secret, so the forge has something real to mask in logs.
  db.setSecret(REPO, "SIGNING_KEY", `ldg_sign_${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("hex")}`);
  db.db.close();
  const bare = bareDir(REPO);
  await gitOk(["init", "-q", "--bare", "-b", "main", bare], SANDBOX);
  installHooks(bare);
}

/** Clone the origin as the owner, lay a seed overlay on top, commit and push. */
export async function ownerCommit(overlay: string, message: string, branch = "main", date?: string): Promise<string> {
  const dir = join(paths.ci, `owner-${Date.now()}`);
  const env = { ...identityEnv("owner"), ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
  try {
    await gitOk(["clone", "-q", bareDir(REPO), dir], paths.ci);
    const hasMain = (await gitOk(["branch", "-r"], dir)).includes("origin/main");
    if (hasMain) await gitOk(["checkout", "-q", "-B", branch, "origin/main"], dir);
    else await gitOk(["checkout", "-q", "-b", branch], dir);
    cpSync(overlay, dir, { recursive: true });
    await gitOk(["add", "-A"], dir);
    await gitOk(["commit", "-q", "-m", message], dir, env);
    await gitOk(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], dir, env);
    return await gitOk(["rev-parse", "HEAD"], dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const seedBase = () => ownerCommit(join(SEED, "base"), "ledger 2.3.1: amount parsing and logging");
export const seedBreak = () => ownerCommit(join(SEED, "break"), "show due dates on invoices");
export const sandboxExists = () => existsSync(paths.tokens) && existsSync(bareDir(REPO));
