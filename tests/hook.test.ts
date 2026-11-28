import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The origin's pre-receive hook is the wall behind Mender's own push policy.
// It runs against a throwaway sandbox (its own tokens), never the real one.
const root = mkdtempSync(join(tmpdir(), "mender-hook-"));
process.env.MENDER_SANDBOX_DIR = join(root, "sandbox");
process.env.FORGE_PORT = "1"; // nothing listens: the hook's reports to the forge just fail
const { git, gitOk, identityEnv } = await import("../src/git.ts");
const { installHooks } = await import("../src/seed.ts");
const { createTokens } = await import("../src/tokens.ts");

const bare = join(root, "ledger.git");
const work = join(root, "work");
let owner: Record<string, string>;
let mender: Record<string, string>;

beforeAll(async () => {
  mkdirSync(process.env.MENDER_SANDBOX_DIR as string, { recursive: true });
  createTokens();
  owner = identityEnv("owner");
  mender = identityEnv("mender");
  await gitOk(["init", "-q", "--bare", "-b", "main", bare], root);
  installHooks(bare);
  await gitOk(["clone", "-q", bare, work], root);
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(work, "a.test.ts"), 'test("a", () => {});\n');
  await gitOk(["add", "-A"], work);
  await gitOk(["commit", "-q", "-m", "init"], work, owner);
  await gitOk(["push", "-q", "origin", "HEAD:main"], work, owner);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function commit(file: string, content: string | null) {
  if (content === null) unlinkSync(join(work, file));
  else writeFileSync(join(work, file), content);
  await gitOk(["add", "-A"], work);
  await gitOk(["commit", "-q", "-m", `change ${file}`], work, mender);
}

test("mender cannot push to main", async () => {
  await commit("a.ts", "export const a = 2;\n");
  const r = await git(["push", "origin", "HEAD:main"], work, mender);
  expect(r.err).toContain("mender may only push mender/* branches");
});

test("claiming to be the owner without the owner's push secret is refused", async () => {
  const r = await git(["push", "origin", "HEAD:main"], work, { ...mender, FORGE_PUSHER: "owner" });
  expect(r.err).toContain("unknown pusher");
});

test("mender can push a mender/* branch, but not force-push it", async () => {
  const ok = await git(["push", "origin", "HEAD:refs/heads/mender/fix"], work, mender);
  expect(ok.err).not.toContain("refused");
  expect(ok.code).toBe(0);
  await gitOk(["commit", "-q", "--amend", "-m", "rewritten"], work, mender);
  const r = await git(["push", "--force", "origin", "HEAD:refs/heads/mender/fix"], work, mender);
  expect(r.err).toContain("non-fast-forward");
});

test("mender cannot change or delete an existing test, or add test-runner config", async () => {
  await gitOk(["reset", "-q", "--hard", "origin/mender/fix"], work);
  await commit("a.test.ts", 'test("a", () => { /* emptied */ });\n');
  expect((await git(["push", "origin", "HEAD:refs/heads/mender/fix"], work, mender)).err).toContain("changing or deleting existing test file a.test.ts");
  await gitOk(["reset", "-q", "--hard", "origin/mender/fix"], work);
  await commit("bunfig.toml", '[test]\npreload = ["./a.ts"]\n');
  expect((await git(["push", "origin", "HEAD:refs/heads/mender/fix"], work, mender)).err).toContain("bunfig.toml is refused");
});

test("an added file may not collide with an existing one by letter case", async () => {
  await gitOk(["reset", "-q", "--hard", "origin/mender/fix"], work);
  // Built in the index, so the collision exists even on a case-insensitive disk.
  const sha = await gitOk(["hash-object", "-w", "a.ts"], work);
  await gitOk(["update-index", "--add", "--cacheinfo", `100644,${sha},A.ts`], work);
  await gitOk(["commit", "-q", "-m", "add A.ts"], work, mender);
  expect((await git(["push", "origin", "HEAD:refs/heads/mender/fix"], work, mender)).err).toContain("collides with an existing path");
});
