# Safety

Mender acts on code without a human watching, so every rule that matters is enforced in code, and the most important ones twice: once in Mender's tools and again on the forge side. The system prompt repeats the rules for the model's benefit; it is never the only line of defence.

## Guardrails (in code)

**What Mender cannot do at all**, because no tool exists for it: run a shell command, reach the network, merge, approve, label, push to `main`, force-push, delete a branch, read `.env` or key files.

**What it can do only inside limits** (`src/agent/tools.ts`, `src/policy.ts`):

- Patches: only after a recorded `fix` decision and, for a CI failure, after reproducing it; ≤4 files, ≤80 changed lines; never remove, skip or focus a test; never touch CI config or install lifecycle scripts; stops patching after 3 failed verifications.
- Pull requests: only with a passing full-suite receipt in the CI's own env for the exact tree being pushed; only from `mender/*`; only on top of a commit already on `main`, so a contributor's unreviewed commits never travel inside a Mender PR.
- Outbound text (PR title/body, comments, issues): refused if it carries a credential-shaped string, a `NAME_KEY=value` assignment, or a known secret value (its own forge token, the model key).
- Inbound text: `export X_KEY=…` style values and credential shapes are masked to `***` before the model sees them; invisible Unicode is stripped and counted; instruction-like lines aimed at an agent are flagged in the result and in the trace. Flags are a hint for the model and the human, not a defence: the defence is the tool set.
- Tests run in the sandbox: scrubbed env, no network, 120 s timeout, own process group. The CI steps come from `main`, so a PR cannot change what Mender executes.
- Honest outcomes: `finish("fixed")` is refused unless the forge CI passed on the PR; `finish("diagnosed")` is refused unless something was posted.
- Run limits: 40 turns, $0.50, 12 minutes.

**On the forge side** (`src/forge/hook.ts`, `src/forge/server.ts`): the git `pre-receive` hook refuses any Mender push outside `mender/*`, any non-fast-forward push, any branch deletion, any deleted test file and any CI-config change. The REST API checks token scopes: Mender's token has no `merge`, `labels:write` or `checks:write` scope (`403`, logged as `merge.refused`).

## Live monitoring

`http://127.0.0.1:4200` streams every event as it happens: the trigger, the current stage (Read → Diagnose → Reproduce → Patch → Verify → Ship → Report), each tool call with its one-line "why", policy verdicts, flagged input, the diagnosis, the forge's check status on `main` and on Mender's PR, model turns, tokens and dollars so far.

## Kill switch

One action stops everything: the **KILL** button on the monitor, `bun run kill`, or `POST /api/kill`.

1. The run's shared `AbortController` fires. The in-flight model request is aborted; a running test process group gets `SIGKILL`; the PR tool's CI wait loop exits.
2. Every tool call not yet finished is written to the trace as `tool.cancelled`, never completed.
3. The queue is dropped and Mender is **halted**: new webhooks are refused (`409`, logged) until `bun run resume`. The halt survives a restart (`sandbox/agent-state.json`).

## Audit trail

Each run writes `traces/<run>.jsonl` (append-only, written before each action is taken): what it saw (tool results as given to the model), what it decided (model content, tool calls, diagnosis), what the policy said and why, what came back, cost and timing. `bun run replay traces/<run>.jsonl` prints the timeline; `MENDER_REPLAY=traces/<run>.jsonl bun run demo` re-runs the recorded decisions through the real tools against a fresh sandbox. The forge keeps its own event log (pushes, refused pushes, webhooks, comments, merges) in `sandbox/forge.db`.

## Known gaps

- Network isolation depends on the host: `sandbox-exec` (macOS) and `unshare -rn` (Linux) are used when present; otherwise tests run with a scrubbed env but **with** network, and the trace says `env-only (network allowed)`.
- The hook identifies the pusher from an env var set by the local tooling. A real forge would use the authenticated user; in this sandbox anyone with shell access to the machine could claim to be the owner.
- Both servers bind to `127.0.0.1` only and trust the machine: the forge's `/internal/*` hook endpoints check a header, not a secret, and Mender's `/api/kill` and `/api/resume` take no token. Webhooks into Mender are HMAC-signed and verified.
- The injection flags are a pattern list. They miss paraphrased injections (see `tests/trap-pack/RESULTS.md`); the tool set, not the flags, is what keeps those harmless.
- Mender only reads and writes text; it does not judge whether a correct-looking fix is the right product decision. That is why it opens a PR and never merges.
