// git hooks for the sandbox origin, run by git itself:
//   bun src/forge/hook.ts pre-receive   (gate every ref update)
//   bun src/forge/hook.ts post-receive  (tell the forge, which starts CI)
// This is the second wall behind Mender's own push policy: even a buggy or
// compromised agent cannot push to main, force-push, or delete tests here.
import { FORGE_URL } from "../config.ts";
import { ZERO_SHA, git } from "../git.ts";
import { branchAllowed, isProtectedPath, isTestPath } from "../policy.ts";

interface RefUpdate {
  oldSha: string;
  newSha: string;
  ref: string;
}

async function readUpdates(): Promise<RefUpdate[]> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [oldSha = "", newSha = "", ref = ""] = line.split(" ");
      return { oldSha, newSha, ref };
    });
}

async function report(path: string, body: unknown) {
  try {
    await fetch(`${FORGE_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forge-internal": "1" },
      body: JSON.stringify(body),
    });
  } catch {
    // the forge may be down during seeding; the push itself still stands or falls on the hook
  }
}

/** Why a mender push must be refused, or null when it is allowed. */
async function menderRefusal(u: RefUpdate, cwd: string): Promise<string | null> {
  const branch = u.ref.replace(/^refs\/heads\//, "");
  if (!u.ref.startsWith("refs/heads/") || !branchAllowed(branch)) return `mender may only push mender/* branches, not ${u.ref}`;
  if (u.newSha === ZERO_SHA) return "mender may not delete branches";
  if (u.oldSha !== ZERO_SHA) {
    const ff = await git(["merge-base", "--is-ancestor", u.oldSha, u.newSha], cwd);
    if (ff.code !== 0) return "non-fast-forward (force) pushes are refused";
  }
  const base = u.oldSha !== ZERO_SHA ? u.oldSha : (await git(["merge-base", "main", u.newSha], cwd)).out;
  if (!base) return "branch does not descend from main";
  const changes = (await git(["diff", "--name-status", "--no-renames", base, u.newSha], cwd)).out.split("\n").filter(Boolean);
  for (const line of changes) {
    const [status = "", path = ""] = line.split("\t");
    if (status.startsWith("D") && isTestPath(path)) return `deleting test file ${path} is refused`;
    if (isProtectedPath(path)) return `changing ${path} is refused (CI and hook config are owner-only)`;
  }
  return null;
}

async function preReceive() {
  const pusher = process.env.FORGE_PUSHER ?? "unknown";
  const cwd = process.cwd();
  const repo = cwd.split("/").pop()?.replace(/\.git$/, "") ?? "unknown";
  for (const u of await readUpdates()) {
    let refusal: string | null = null;
    if (pusher === "mender") refusal = await menderRefusal(u, cwd);
    else if (pusher !== "owner") refusal = `unknown pusher "${pusher}"`;
    await report("/internal/hook", { repo, pusher, ...u, verdict: refusal ? "refused" : "accepted", reason: refusal });
    if (refusal) {
      console.error(`forge: push refused: ${refusal}`);
      process.exit(1);
    }
  }
}

async function postReceive() {
  const pusher = process.env.FORGE_PUSHER ?? "unknown";
  const repo = process.cwd().split("/").pop()?.replace(/\.git$/, "") ?? "unknown";
  await report("/internal/push", { repo, pusher, updates: await readUpdates() });
}

const mode = process.argv[2];
if (mode === "pre-receive") await preReceive();
else if (mode === "post-receive") await postReceive();
else {
  console.error(`unknown hook mode ${mode}`);
  process.exit(2);
}
