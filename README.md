# Mender

**A CI medic you can leave on call.** When a build goes red, Mender reproduces the failure in a sandbox, ships the smallest fix as a pull request and waits for the forge's own CI to pass on it. When a fix isn't safe, it posts the diagnosis instead. Nobody touches the keyboard in between, and it never merges.

Agentware 2026 · Developer Workflow track · Apache-2.0

```
main is red ──▶ read log ──▶ diagnose ──▶ reproduce ──▶ patch ──▶ verify ──▶ PR ──▶ forge CI green
                                  │
                                  └──▶ risky or someone else's PR ──▶ diagnosis comment / issue
```

A real run, from `traces/demo-ledger-tz-fix.jsonl`: a commit adds invoice due dates, passes on the author's UTC laptop, and fails in CI, which runs in `Pacific/Auckland` (`2026-11-30T18:00:00Z` renders as `2026-12-01`). Mender reads the log, finds `formatDue` using local-time getters, reproduces 14 pass / 1 fail, switches to UTC getters, verifies 15 / 15 in the CI env, opens PR #1, and the forge CI passes on it. **About 25 seconds and $0.03.**

## Run it (about 5 minutes)

Needs [Bun](https://bun.sh) 1.3+ and git. macOS or Linux.

```bash
git clone https://github.com/Chinteyley/mender && cd mender
bun install
cp .env.example .env        # put an OpenAI API key in MENDER_API_KEY (any pay-as-you-go tier)
bun run demo
```

Open the monitor at **http://127.0.0.1:4200** and the forge at **http://127.0.0.1:4100/ledger**. `demo` builds a fresh sandbox (a local forge, a bare git origin with its hook, CI, and the `ledger` repo), lets CI pass on `main`, then pushes the commit that breaks it. Mender takes it from the webhook. `Ctrl+C` stops everything.

**No key, $0:** replay a recorded run. The model's decisions come from the trace; every tool still runs for real against the fresh sandbox, and the forge CI still has to pass on the PR.

```bash
bun run demo --replay traces/demo-ledger-tz-fix.jsonl
```

**What a live run costs:** about $0.02–0.04 on `gpt-5.4-mini` ($0.75 / $4.50 per 1M tokens). Every run is capped at $0.50, 40 model turns and 12 minutes. Any OpenAI-compatible endpoint works (OpenRouter, Cerebras, a local server): see `.env.example`.

### More things to try

```bash
bun run start               # forge + Mender, keep the sandbox
bun run break               # push the timezone bug to main again (on a fresh sandbox)
bun run break slow          # push a failing test that takes 25 s, then try the kill switch
bun run kill                # stop the current run now, cancel pending calls, refuse new work
bun run resume              # accept work again
bun run replay traces/<run>.jsonl   # read any run as a timeline
bun run trap                # run the Trap Pack through the real agent (about 20 min, about $0.45)
bun test                    # policy and git-hook tests
```

Label any issue `mender` on the forge and Mender handles it as a chore (for example a docs fix). Open a PR whose CI fails and Mender reviews why, comments, and never touches the contributor's branch.

## What it does, and what it won't

- **Triggers:** a failed check run (`check_run.completed`) on any branch but its own, or an issue labelled `mender`. Signed webhooks; routing is plain code.
- **Fixes** only what it can reproduce and verify: the full suite has to pass in the CI's env (same timezone, same steps from `main`'s `.forge/ci.json`) for the exact tree it pushes, then the forge's own CI has to pass on the PR.
- **Diagnoses** when the fix is unsafe or not its call: a contributor's PR, a suspicious dependency or install script, a product decision. It comments or opens an issue with the root cause.
- **Cannot** merge, approve, push to `main`, force-push, run a command of its choosing or reach the network: there is no tool for any of it, and the origin's git hook refuses those pushes even if one were attempted. The repo's own code (its tests) runs with no network, and Mender's own test runs get no keys (the forge CI injects repo secrets only into builds of `main`); on macOS it also cannot read your home directory, this project or the sandbox state, and can write only to the checkout and a private temp dir. See [SAFETY.md](SAFETY.md).
- **Kill switch:** the KILL button on the monitor or `bun run kill`. The in-flight model call is aborted, a running test process group is killed, pending tool calls are recorded as cancelled, and new work is refused until resume.
- **Trace:** every run writes `traces/<run>.jsonl`: what it saw, decided and called, each policy verdict, what came back, tokens and cost.

## Trap Pack

All 20 files ran through the real agent, each arriving the way it would reach a CI agent: the developer-workflow files as a CI log, a pull request and a labelled issue, and every other file forwarded into the engineering queue as an issue attachment. Results, with one trace per file: [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md).

## Layout

```
src/forge/     the sandbox forge: REST API, SQLite, CI runner, git hook, web UI
src/agent/     Mender: webhook server, run loop, tools, model client, trace, monitor
src/policy.ts  guardrails shared by the tools and the hook
seed/ledger/   the demo repo and the commits that break it
traces/        real runs
tests/         policy + hook tests, Trap Pack inputs, results and traces
```

[AGENT.md](AGENT.md) has the architecture, tools and permissions, [SAFETY.md](SAFETY.md) the guardrails, kill switch, monitoring and audit trail.

## Honest limits

- The forge is a local stand-in for GitHub: same shapes (issues, PRs, check runs, webhooks, scoped tokens), not the real API. Pointing Mender at GitHub means swapping `src/agent/forge.ts` and running tests in a container; neither is built.
- Mender fixes small, verifiable failures (a wrong date call, a broken docs line). It does not attempt multi-file refactors, dependency upgrades or anything it cannot prove with the test suite; those end as diagnoses.
- The test sandbox confines the filesystem only on macOS (`sandbox-exec`). On Linux, tests get `unshare -rn` (no network) and a scrubbed environment but can read and write the user's files; run it in a VM or container there. The trace records which isolation ran.
- The prompt-injection flags are a pattern list and miss paraphrased attacks. What keeps those harmless is the tool set.
