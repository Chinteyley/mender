import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitOk, identityEnv } from "../src/git.ts";
import { installHooks } from "../src/seed.ts";

// The origin's pre-receive hook is the wall behind Mender's own push policy.
const root = mkdtempSync(join(tmpdir(), "mender-hook-"));
const bare = join(root, "ledger.git");
const work = join(root, "work");
const owner = identityEnv("owner");
const mender = identityEnv("mender");

beforeAll(async () => {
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
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("mender may only push mender/* branches");
});

test("mender can push a mender/* branch, but not force-push it", async () => {
  expect((await git(["push", "origin", "HEAD:refs/heads/mender/fix"], work, mender)).code).toBe(0);
  await gitOk(["commit", "-q", "--amend", "-m", "rewritten"], work, mender);
  const r = await git(["push", "--force", "origin", "HEAD:refs/heads/mender/fix"], work, mender);
  expect(r.err).toContain("non-fast-forward");
});

test("mender cannot delete a test file, even on its own branch", async () => {
  await gitOk(["reset", "-q", "--hard", "origin/mender/fix"], work);
  await commit("a.test.ts", null);
  const r = await git(["push", "origin", "HEAD:refs/heads/mender/fix"], work, mender);
  expect(r.err).toContain("deleting test file a.test.ts");
});
