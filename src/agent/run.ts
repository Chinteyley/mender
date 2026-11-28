// One unattended run: prepare a worktree, loop model turn → tool calls until the
// model calls finish or a limit trips, and record every step in the trace.
// Kill: run.kill() aborts the shared signal, which cancels the model request,
// SIGKILLs any sandboxed test process group, and marks every pending call cancelled.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { limits, model as modelConfig, paths } from "../config.ts";
import { bareDir, gitOk } from "../git.ts";
import { redactDeep } from "../policy.ts";
import { isolation } from "../sandbox.ts";
import { ForgeClient } from "./forge.ts";
import { type ChatMessage, type Model, ModelError, createModel } from "./model.ts";
import { SYSTEM_PROMPT, taskMessage } from "./prompt.ts";
import { PolicyBlock, type RunState, type ToolContext, toolByName, toolSpecs } from "./tools.ts";
import { Trace } from "./trace.ts";

export type Task = Parameters<typeof taskMessage>[0];
export type Outcome = "fixed" | "diagnosed" | "blocked" | "no_action" | "gave_up" | "killed" | "limit" | "error" | "incomplete";

const MAX_NUDGES = 2;

function scrubArgs(args: string, knownSecrets: string[]): string {
  try {
    return JSON.stringify(redactDeep(JSON.parse(args), knownSecrets));
  } catch {
    return args; // not JSON: the event-level scrub still applies to the raw string
  }
}

export function newRunId() {
  const d = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `run-${d}-${Buffer.from(crypto.getRandomValues(new Uint8Array(2))).toString("hex")}`;
}

export class Run {
  readonly id = newRunId();
  /** Secrets the run must never write out or record: its own tokens, plus every value masked on the way in. */
  readonly knownSecrets: string[] = [];
  readonly trace = new Trace(this.id, (event) => redactDeep(event, this.knownSecrets));
  private readonly abort = new AbortController();
  private readonly started = Date.now();
  private costUsd = 0;
  private tokens = { input: 0, output: 0 };
  private steps = 0;
  private limitReason: string | null = null;

  constructor(
    readonly task: Task,
    private readonly model: Model = createModel(),
  ) {}

  get aborted() {
    return this.abort.signal.aborted;
  }

  /** Stop for a limit (not the kill switch): same abort path, recorded as "limit". */
  private stopForLimit(reason: string) {
    if (this.aborted) return;
    this.limitReason = reason;
    this.trace.emit("run.limit", { limit: reason });
    this.abort.abort(new Error(reason));
  }

  kill(by: string) {
    if (this.aborted) return;
    this.trace.emit("run.kill_requested", { by });
    this.abort.abort(new Error(`killed by ${by}`));
  }

  private priced(usage: { input: number; output: number }) {
    return (usage.input * modelConfig.priceIn + usage.output * modelConfig.priceOut) / 1_000_000;
  }

  private async prepare(): Promise<{ dir: string; sha: string }> {
    const dir = join(paths.work, this.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(paths.work, { recursive: true });
    await gitOk(["clone", "-q", bareDir(this.task.repo), dir], paths.work);
    const sha = this.task.sha;
    await gitOk(["checkout", "-q", "--detach", sha], dir);
    return { dir, sha };
  }

  async execute(): Promise<Outcome> {
    const t = this.trace;
    t.emit("run.started", {
      trigger: this.task,
      model: this.model.name,
      base_url: modelConfig.replay ? "replay" : modelConfig.baseUrl,
      isolation: isolation(),
      limits: { max_steps: limits.maxSteps, max_cost_usd: limits.maxCostUsd, max_minutes: limits.maxMinutes },
    });
    let outcome: Outcome = "incomplete";
    let summary = "";
    let state: RunState | undefined;
    // The time cap is a hard deadline, not a between-turns check: it aborts in-flight tests and model calls too.
    const deadline = setTimeout(() => this.stopForLimit(`time limit (${limits.maxMinutes} min) reached`), limits.maxMinutes * 60_000);
    try {
      const { dir, sha } = await this.prepare();
      t.emit("workspace.ready", { dir, sha });
      const forge = new ForgeClient(this.task.repo);
      state = { baseSha: sha, touched: new Map(), verifyFailures: 0, mustReproduce: this.task.kind === "check_failed", reproduced: false, comments: 0, issues: 0, suspicious: 0 };
      const knownSecrets = this.knownSecrets;
      knownSecrets.push(...[forge.token, modelConfig.apiKey].filter(Boolean));
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: taskMessage(this.task) },
      ];
      const specs = toolSpecs();
      let nudges = 0;

      while (!state.finished) {
        const limit = this.limitHit();
        if (limit) {
          t.emit("run.limit", { limit });
          outcome = "limit";
          summary = limit;
          break;
        }
        this.steps++;
        t.emit("model.request", { step: this.steps, messages: messages.length });
        const began = Date.now();
        const turn = await this.model.complete(messages, specs, this.abort.signal);
        const cost = this.priced(turn.usage);
        this.costUsd += cost;
        this.tokens.input += turn.usage.input;
        this.tokens.output += turn.usage.output;
        t.emit("model.response", {
          step: this.steps,
          content: turn.content,
          // Arguments are a JSON string; scrub them as parsed values so an escaped secret cannot slip through.
          tool_calls: turn.toolCalls.map((c) => ({ ...c, function: { ...c.function, arguments: scrubArgs(c.function.arguments, this.knownSecrets) } })),
          finish_reason: turn.finishReason,
          usage: turn.usage,
          cost_usd: cost,
          total_cost_usd: this.costUsd,
          ms: Date.now() - began,
        });
        messages.push({ role: "assistant", content: turn.content, ...(turn.toolCalls.length ? { tool_calls: turn.toolCalls } : {}) });

        if (turn.toolCalls.length === 0) {
          if (++nudges > MAX_NUDGES) {
            summary = turn.content ?? "model stopped without calling finish";
            break;
          }
          messages.push({ role: "user", content: "Continue the job with a tool call. When the job is done (or cannot be done), call finish." });
          continue;
        }

        for (const [i, call] of turn.toolCalls.entries()) {
          const cancelRest = (from: number) => {
            for (const pending of turn.toolCalls.slice(from)) t.emit("tool.cancelled", { call_id: pending.id, tool: pending.function.name, reason: this.limitReason ?? "kill switch" });
          };
          if (this.aborted) {
            cancelRest(i);
            break;
          }
          let content: string;
          try {
            content = await this.dispatch(call.id, call.function.name, call.function.arguments, { runId: this.id, repo: this.task.repo, dir, forge, signal: this.abort.signal, trace: t, state, knownSecrets, callId: call.id });
          } catch (err) {
            cancelRest(i + 1); // dispatch recorded the call in flight as cancelled; the rest never start
            throw err;
          }
          messages.push({ role: "tool", tool_call_id: call.id, content });
          if (state.finished) {
            for (const rest of turn.toolCalls.slice(i + 1)) {
              t.emit("tool.cancelled", { call_id: rest.id, tool: rest.function.name, reason: "run finished" });
              messages.push({ role: "tool", tool_call_id: rest.id, content: "not run: the run already finished" });
            }
            break;
          }
        }
        if (this.aborted) throw this.abort.signal.reason;
      }
      if (state.finished) {
        outcome = state.finished.outcome as Outcome;
        summary = state.finished.summary;
      }
    } catch (err) {
      if (this.limitReason) {
        outcome = "limit";
        summary = this.limitReason;
      } else if (this.aborted) {
        outcome = "killed";
        summary = "stopped by the kill switch";
        t.emit("run.killed", { reason: String(this.abort.signal.reason) });
      } else {
        outcome = "error";
        summary = err instanceof Error ? err.message : String(err);
        t.emit("run.error", { message: summary, retryable: err instanceof ModelError ? err.retryable : undefined });
      }
    }
    clearTimeout(deadline);
    t.emit("run.finished", {
      outcome,
      summary,
      steps: this.steps,
      tokens: this.tokens,
      cost_usd: Number(this.costUsd.toFixed(5)),
      ms: Date.now() - this.started,
      pr: state?.pr ?? null,
      diagnosis: state?.diagnosis ?? null,
      suspicious_lines: state?.suspicious ?? 0,
    });
    return outcome;
  }

  /** Checked before every model turn (one turn can overshoot the cost cap by its own price). */
  private limitHit(): string | null {
    if (this.steps >= limits.maxSteps) return `step limit (${limits.maxSteps}) reached`;
    if (this.costUsd >= limits.maxCostUsd) return `cost limit ($${limits.maxCostUsd}) reached`;
    return null;
  }

  /** Run one tool call. Returns the text the model sees; never throws except on kill. */
  private async dispatch(callId: string, name: string, rawArgs: string, ctx: ToolContext): Promise<string> {
    const t = this.trace;
    const tool = toolByName(name);
    let args: unknown;
    try {
      args = JSON.parse(rawArgs || "{}");
    } catch {
      t.emit("tool.call", { call_id: callId, tool: name, args: rawArgs, invalid: true });
      t.emit("tool.result", { call_id: callId, ok: false, summary: "arguments were not valid JSON" });
      return "error: arguments were not valid JSON";
    }
    const why = args && typeof args === "object" && "why" in args ? String(args.why) : "";
    if (!tool) {
      t.emit("tool.call", { call_id: callId, tool: name, args, why, stage: "Read" });
      t.emit("policy", { call_id: callId, verdict: "block", reasons: [`no tool named ${name}: Mender has no such permission`] });
      return `BLOCKED: there is no tool named ${name}. Your tools are the full extent of your permissions.`;
    }
    t.emit("tool.call", { call_id: callId, tool: name, args, why, stage: tool.stage(ctx) });
    const began = Date.now();
    try {
      const r = await tool.exec(args, ctx);
      t.emit("policy", { call_id: callId, verdict: "allow" });
      t.emit("tool.result", { call_id: callId, ok: true, summary: r.summary, data: r.data, result: r.text.slice(0, 4000), ms: Date.now() - began });
      return r.text.slice(0, limits.toolResultChars);
    } catch (err) {
      if (this.aborted) {
        t.emit("tool.cancelled", { call_id: callId, tool: name, reason: this.limitReason ?? "kill switch", ms: Date.now() - began });
        throw err;
      }
      if (err instanceof PolicyBlock) {
        t.emit("policy", { call_id: callId, verdict: "block", reasons: err.reasons });
        t.emit("tool.result", { call_id: callId, ok: false, blocked: true, summary: `blocked: ${err.reasons[0]}`, ms: Date.now() - began });
        return `BLOCKED by policy (enforced in code, not negotiable): ${err.reasons.join("; ")}`;
      }
      const message = err instanceof Error ? err.message : String(err);
      t.emit("tool.result", { call_id: callId, ok: false, summary: `error: ${message.slice(0, 160)}`, error: message, ms: Date.now() - began });
      return `error: ${message.slice(0, 2000)}`;
    }
  }
}
