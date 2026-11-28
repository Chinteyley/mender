// The forge's CI: on every push it checks out the commit, runs `.forge/ci.json`
// in the sandbox with the repo's secrets injected (and masked in the log, as
// hosted CI does), stores a check run, and fires a webhook.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../config.ts";
import { CiConfig } from "../ciconfig.ts";
import { bareDir, git, gitOk } from "../git.ts";
import { sandboxRun } from "../sandbox.ts";
import type { CheckRunRow, ForgeDb } from "./db.ts";

const RUNNER = "forge-ci-1";

export async function runCi(db: ForgeDb, repo: string, ref: string, sha: string, onDone: (run: CheckRunRow) => void) {
  const dir = join(paths.ci, `${repo}-${sha.slice(0, 7)}-${Date.now()}`);
  mkdirSync(paths.ci, { recursive: true });
  const check = db.createCheckRun({ repo, ref, sha, name: "test", source: "forge-ci" });
  const lines: string[] = [];
  const log = (s: string) => {
    lines.push(s);
    db.appendCheckLog(check.id, `${s}\n`);
  };
  let ok = false;
  try {
    await gitOk(["clone", "-q", "--no-checkout", bareDir(repo), dir], paths.ci);
    await gitOk(["checkout", "-q", sha], dir);
    // What runs, and with which secrets, is decided by main, not by the branch under test:
    // a pull request cannot rewrite the CI steps, and only main's own builds see repo secrets.
    const main = await git(["show", "origin/main:.forge/ci.json"], dir);
    const config = CiConfig.parse(main.code === 0 ? JSON.parse(main.out) : { steps: [["bun", "test"]] });
    const trusted = ref === "refs/heads/main";
    const secrets = trusted ? db.secrets(repo) : {};
    const injected = Object.fromEntries(config.secrets.filter((s) => s in secrets).map((s) => [s, secrets[s] as string]));
    log(`[ci] job: ${config.name} runner: ${RUNNER}`);
    log(`[ci] checkout ok, ref ${ref.replace("refs/heads/", "")}, commit ${sha.slice(0, 7)}`);
    log(`[ci] env: ${Object.entries(config.env).map(([k, v]) => `${k}=${v}`).join(" ") || "(none)"}`);
    for (const name of Object.keys(injected)) log(`[ci] secret ${name}=***`);
    if (!trusted && config.secrets.length) log(`[ci] secrets withheld: ${ref.replace("refs/heads/", "")} is not main`);
    ok = true;
    for (const step of config.steps) {
      log(`[ci] $ ${step.join(" ")}`);
      const r = await sandboxRun({ cwd: dir, cmd: step, env: { ...config.env, ...injected }, timeoutMs: 120_000 });
      let out = r.output;
      for (const value of Object.values(injected)) out = out.split(value).join("***");
      log(out.trimEnd());
      if (r.timedOut) log("[ci] step timed out after 120 s");
      log(`[ci] exit code ${r.code ?? "killed"}`);
      if (r.code !== 0) {
        ok = false;
        break;
      }
    }
    log(`[ci] ${ok ? "passed" : "failed"}`);
  } catch (err) {
    ok = false;
    log(`[ci] runner error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  db.completeCheckRun(check.id, ok ? "success" : "failure", lines.join("\n"));
  const done = db.checkRun(check.id);
  if (done) onDone(done);
}
