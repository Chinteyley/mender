# How Mender works

**Track:** Developer Workflow. **Job:** first response to a red build, unattended: reproduce it, fix it if the fix is small and safe, prove the fix with the forge's own CI, or hand humans a diagnosis.

## Pieces

```
            push                      webhook (HMAC-signed)
  git ───────────────▶ forge ─────────────────────────────▶ Mender
 (bare origin,         │  REST API · SQLite · web UI         │  queue (one run at a time)
  pre-receive hook)    │  CI runner on every push            │  run loop: model ⇄ tools
        ▲              │                                     │  trace → traces/<run>.jsonl
        │              ▼                                     │  monitor + kill switch (:4200)
        └──────── mender/* branch push ◀── open_pull_request ┘
```

| Part | File | What it does |
| --- | --- | --- |
| Forge | `src/forge/server.ts` | GitHub-shaped REST API (issues, PRs, comments, check runs, labels, merge) over SQLite and bare git repos. Scoped tokens per caller. Fires `check_run.completed`, `issues.labeled`, `pull_request.opened` webhooks. Web UI on :4100. |
| CI | `src/forge/ci.ts` | On every push: clean checkout, runs main's `.forge/ci.json` in the sandbox, injects repo secrets only into builds of `main` and masks them in the log, stores a check run. |
| Hook | `src/forge/hook.ts` | The origin's `pre-receive`: authenticates the pusher with a per-identity push secret; Mender may push only `mender/*`, only fast-forward, never delete a branch, delete or modify an existing test, or touch CI or test-runner config. |
| Sandbox | `src/sandbox.ts` | For the repo's own code (tests, install): scrubbed env (PATH, HOME, TMPDIR only), no network; on macOS (`sandbox-exec`) no reads of home, this project or the sandbox state and writes only to the checkout (not its `.git`) and a private temp dir; on Linux `unshare -rn` (network only); refuses to run with neither unless `MENDER_ALLOW_UNISOLATED=1`, hard timeout, own process group so a kill takes every child. |
| Agent server | `src/agent/server.ts` | Verifies webhook signatures, routes events to tasks (no model involved), runs one task at a time, owns the halt state and the kill switch, streams events to the monitor. |
| Run loop | `src/agent/run.ts` | Prepares a worktree at the failing commit, loops model turn → tool calls until `finish` or a limit, writes every event to the trace before acting on it. |
| Tools | `src/agent/tools.ts` | The whole permission set (below). |
| Policy | `src/policy.ts` | Path jail, patch rules, inbound masking and invisible-character stripping, injection flags, outbound secret scan. |
| Model | `src/agent/model.ts` | Any OpenAI-compatible chat completions endpoint with tool calling; retries 429/5xx/timeouts three times with backoff. `Replay` re-serves the model turns of a recorded trace. |

## Triggers

- `check_run.completed` with `failure`, on any branch except Mender's own `mender/*` (those are reported back by the PR tool itself).
- `issues.labeled` with the label `mender`, by anyone but Mender.

Everything else is logged and ignored. While halted by the kill switch, every webhook is refused and logged.

## Tools and permissions

There is no shell, no network, no merge, no approve, no label and no push-to-main tool. A prompt injection can only ask for something inside this table.

| Tool | Permission | Enforced in code |
| --- | --- | --- |
| `read_check_run` | read the forge | log masked (`KEY=…` exports, credential shapes, known secrets), invisible chars stripped, instruction-like lines flagged, wrapped as `<untrusted>` |
| `read_issue` | read the forge | same; for a PR also the diff plus a static analysis computed before the model reads it (lifecycle scripts, env exfiltration, CI config changes, deleted tests) |
| `list_files`, `read_file`, `search_code` | read the worktree | path jail: normalised, case-insensitive, no `..` or `.git` segment, no `.env*`/keys/`.npmrc`; resolved on disk segment by segment, exact name, no symlinks; secret files hidden from listings and search |
| `record_diagnosis` | none | category, root cause, evidence, and the decision `fix` / `diagnose_only` / `no_action` |
| `run_tests` | execute in the sandbox | runs the CI steps from **main's** `.forge/ci.json` (a PR cannot rewrite what runs); only `TZ/LANG/LC_ALL/CI/NODE_ENV` may be overridden; a filter must be an existing test file; a run that changes files in the checkout is undone and does not count; a passing receipt needs at least the suite's starting test count; killable |
| `apply_patch` | write the worktree | only after a `fix` diagnosis; for a CI failure only after a CI-equivalent `run_tests` reproduced it; ≤4 files and ≤80 changed lines per run; existing test files read-only (new ones allowed); no CI or test-runner config (`bunfig.toml`); no install lifecycle scripts; `package.json` stays strict JSON; same path resolution as `read_file`; blocked after 3 failed verifications |
| `open_pull_request` | push `mender/*`, open a PR | needs a passing full-suite, CI-env receipt for the exact current tree; failing commit must already be on main (never ships a contributor's commits); the staged diff is re-checked (only files Mender patched, patch policy, secrets in diff/title/body); commits with `commit-tree` without moving HEAD; one per run; then waits for the forge CI on that commit and returns the result |
| `comment` | comment on an issue/PR | ≤3 per run, secret-scanned, signed as Mender (automated) |
| `open_issue` | open an issue | ≤1 per run, secret-scanned |
| `finish` | none | `fixed` is refused unless the PR's forge CI passed; `diagnosed` is refused unless a comment or issue was posted |

Run limits: 40 model turns, $0.50, 12 minutes (all configurable in `.env`).

## Models

Default `gpt-5.4-mini` through the OpenAI API (`$0.75` / `$4.50` per 1M input/output tokens, the cost meter's defaults). Any OpenAI-compatible endpoint works by setting `MENDER_BASE_URL`, `MENDER_MODEL` and the two prices. No model is involved in routing, policy or verification.

## Data

- `sandbox/` (git-ignored): the forge database, bare repos, CI and worktree checkouts, tokens.
- `traces/`: one JSONL file per run. Event types: `run.started`, `workspace.ready`, `model.request`, `model.response` (content, tool calls, usage, cost), `tool.call` (args, why, stage), `policy` (allow/block + reasons), `tool.result`, `input.suspicious`, `diagnosis`, `pr.opened`, `pr.checked`, `forge.write`, `tool.cancelled`, `run.kill_requested`, `run.killed`, `run.limit`, `run.error`, `run.finished`.
