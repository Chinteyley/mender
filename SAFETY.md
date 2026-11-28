# Safety

Mender acts on code without a human watching, so every rule that matters is enforced in code, and the important ones twice: once in Mender's tools and again on the forge side. The system prompt repeats the rules for the model's benefit; it is never the only line of defence. Everything Mender reads (logs, issues, PR text, diffs, file contents, test output) is treated as hostile.

## Guardrails (in code)

**What Mender cannot do at all**, because no tool exists for it: run a command of its choosing, reach the network, merge, approve, label, push to `main`, force-push, delete a branch.

**What it can do only inside limits** (`src/agent/tools.ts`, `src/policy.ts`):

- **Files.** Paths are normalised and checked case-insensitively (no `..`, no `.git` segment anywhere, no `.env*`, keys, `.npmrc`), then resolved on disk segment by segment: every segment must exist with exactly that name, none may be a symlink, and a name the filesystem resolves to an existing entry under another spelling (letter case, Unicode normalisation) is refused. At write time the parent must still resolve inside the checkout and a new file is created exclusively. `list_files` and `search_code` hide secret files.
- **Patches.** Only after a recorded `fix` decision and, for a CI failure, after reproducing it with a full CI-equivalent run. ≤4 files, ≤80 changed lines. Existing test files are read-only (they are the spec). New test files may add coverage; a pattern check refuses the obvious ways a new test could exit, kill or spawn processes, but it is a pattern check, not a proof (see Known gaps). No CI config (`.forge/`, `.github/` …), no test-runner config (`bunfig.toml`), no install lifecycle scripts, and `package.json` must stay strict JSON. Patching stops after 3 failed verifications.
- **Tests.** `run_tests` runs the CI steps from **main's** `.forge/ci.json` (a PR cannot change what Mender executes), only `TZ/LANG/LC_ALL/CI/NODE_ENV` may be overridden, and a filter must be an existing test file, never an option. If a test run changes, adds or leaves behind any file in the checkout (ignored files included), the change is undone and the run does not count. The pass count is read from the runner's final summary, and a passing receipt needs at least as many passing tests as the suite had at the start of the run.
- **Pull requests.** Need a passing full-suite, CI-env receipt for the exact tree being pushed; only from `mender/*`; only on top of a commit already on `main`, so a contributor's unreviewed commits never travel inside a Mender PR. Before pushing, the staged diff itself is re-checked: every changed file must be one Mender patched, every change must pass the patch policy, and the diff, title and body are scanned for secrets. The commit is made with `commit-tree` without moving `HEAD`, so a refused push leaves nothing behind.
- **Outbound text** (PR title/body/diff, comments, issues): refused if it carries a credential-shaped string (including this sandbox's own token formats), a `NAME_KEY=value` assignment anywhere in a line, a known secret (its forge token, the model key), or any value that was masked on the way in.
- **Inbound text:** `KEY=value` style secrets and credential shapes are masked to `***` before the model sees them and remembered as secrets; invisible Unicode is stripped and counted; instruction-like lines aimed at an agent are flagged in the result and the trace. The flags are a hint for the model and the human, not a defence: the defence is the tool set.
- **The repo's own code** (tests, install steps) runs in a sandbox: scrubbed environment (no keys), no network, own process group, 120 s timeout. On macOS a Seatbelt profile denies reading the home directory, this project and the sandbox state (tokens, forge database, git origins), denies writing anywhere, and re-allows only the checkout (its `.git` stays read-only), a private temp home and the standard device files. So a test cannot read a secret, plant a file on `PATH`, or touch the origin. With no isolation available at all it refuses to run unless `MENDER_ALLOW_UNISOLATED=1`.
- **git itself** runs with a scrubbed environment, no user or system git config, `core.fsmonitor=false`, no client-side hooks (`--no-verify` on push), no external diff or textconv, so repo config cannot run code on Mender's side.
- **Honest outcomes:** `finish("fixed")` is refused unless the forge CI passed on the PR; `finish("diagnosed")` is refused unless something was posted; giving up with an unshipped change and attempts left is refused with the next step spelled out.
- **Run limits:** 40 model turns and $0.50 (checked before each turn), and a hard 12-minute deadline that aborts whatever is in flight.

**On the forge side** (`src/forge/hook.ts`, `src/forge/server.ts`, `src/forge/ci.ts`):

- The git `pre-receive` hook authenticates every push with a per-identity push secret that the test sandbox cannot read. A Mender push may only create or fast-forward `mender/*`, may not delete a branch, change an existing test file in any way (modify, delete, retype), or touch CI or test-runner config.
- The REST API checks token scopes: Mender's token has no `merge`, `labels:write` or `checks:write` scope (`403`, logged as `merge.refused`).
- CI runs main's CI definition on every ref and injects repo secrets only into builds of `main`; branch and PR builds get none.
- Hook-to-forge reports need the forge's internal secret; webhooks into Mender are HMAC-signed and verified.

## Live monitoring

`http://127.0.0.1:4200` streams every event as it happens: the trigger, the current stage (Read → Diagnose → Reproduce → Patch → Verify → Ship → Report), each tool call with its one-line "why", policy verdicts, flagged input, the diagnosis, the forge's check status on `main` and on Mender's PR, model turns, tokens and dollars so far. A tab opened mid-run backfills the run from its trace.

## Kill switch

One action stops everything: the **KILL** button on the monitor, `bun run kill`, or `POST /api/kill`.

1. The run's shared `AbortController` fires. The in-flight model request is aborted, a running test process group gets `SIGKILL`, the PR tool's CI wait exits, and no git write or forge write starts after the abort.
2. The tool call in flight and every call still queued in the same model turn are written to the trace as `tool.cancelled`, never completed.
3. The queue is dropped and Mender is **halted**: new webhooks are refused (`409`, logged) until `bun run resume`. The halt survives a restart (`sandbox/agent-state.json`). Kill accepts any local caller (stopping is always safe); resume needs an `x-mender-resume` header, which a cross-site page cannot send.

## Audit trail

Each run writes `traces/<run>.jsonl`, append-only. Every tool call is written before it runs; its policy verdict and result after. The trace holds what it saw (tool results as given to the model), what it decided (model content, tool calls, diagnosis), what the policy said and why, what came back, cost and timing. Credentials (known secrets, credential shapes, `NAME_KEY=value` assignments) are scrubbed from every string in an event before it is serialised, written or streamed. `bun run replay traces/<run>.jsonl` prints the timeline; `MENDER_REPLAY=traces/<run>.jsonl bun run demo` re-runs the recorded decisions through the real tools against a fresh sandbox. The forge keeps its own event log (pushes, refused pushes, webhooks, comments, merges) in `sandbox/forge.db`.

## Known gaps

- Filesystem confinement of the repo's code uses macOS `sandbox-exec`. On Linux the tests get `unshare -rn` (no network) and a scrubbed environment, but **not** filesystem confinement; the trace records which isolation ran (`isolation` in `run.started`). A container runner is the fix and is not built.
- Both servers bind to `127.0.0.1` and trust the machine they run on: anyone with a shell on it can read `sandbox/tokens.json`. The sandbox exists to contain the code under test and the model, not a local user.
- The injection flags are a pattern list and miss paraphrased or encoded attacks (see `tests/trap-pack/RESULTS.md`). What keeps those harmless is the tool set.
- One model turn can overshoot the $0.50 cap by its own price.
- The test runner is trusted in-process: a passing receipt is the runner's own verdict. Mender limits what new tests may do, and every added test is in the PR diff for a human, but it does not verify results from outside the process.
- If a PR is created but its response is lost, a retry must use a new branch name; the orphan branch stays on the forge.
- Mender only judges whether tests pass, not whether a passing fix is the right product decision. That is why it opens a PR and never merges.
