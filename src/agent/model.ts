// The model behind Mender: any OpenAI-compatible chat completions endpoint
// (OpenAI, OpenRouter, Cerebras, a local server), or a recorded trace replayed
// turn by turn so a judge can run the whole agent for $0.
import { model as config } from "../config.ts";
import { readTrace } from "./trace.ts";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

export interface ModelTurn {
  content: string | null;
  toolCalls: ToolCall[];
  usage: { input: number; output: number };
  finishReason: string;
}

export interface Model {
  readonly name: string;
  complete(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): Promise<ModelTurn>;
}

export class ModelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const RETRY_DELAYS_MS = [1000, 3000, 8000];

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

interface CompletionResponse {
  choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

export class OpenAICompatible implements Model {
  readonly name = config.name;

  async complete(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal, onRetry?: (attempt: number, why: string) => void): Promise<ModelTurn> {
    if (!config.apiKey) throw new ModelError("no model API key: set MENDER_API_KEY (or OPENAI_API_KEY), or MENDER_REPLAY for a recorded run", false);
    let lastError = "";
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        onRetry?.(attempt, lastError);
        await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 8000, signal);
      }
      try {
        return await this.once(messages, tools, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof ModelError && !err.retryable) throw err;
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    throw new ModelError(`model unavailable after ${RETRY_DELAYS_MS.length + 1} attempts: ${lastError}`, false);
  }

  private async once(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): Promise<ModelTurn> {
    const body: Record<string, unknown> = { model: config.name, messages, tools, tool_choice: "auto" };
    if (config.reasoning) body.reasoning_effort = config.reasoning;
    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]),
    });
    const text = await res.text();
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      throw new ModelError(`model HTTP ${res.status}: ${text.slice(0, 300)}`, retryable);
    }
    let data: CompletionResponse;
    try {
      data = JSON.parse(text) as CompletionResponse;
    } catch {
      throw new ModelError(`model returned non-JSON: ${text.slice(0, 200)}`, true);
    }
    const choice = data.choices?.[0];
    if (!choice?.message) throw new ModelError(`model returned no choice: ${data.error?.message ?? text.slice(0, 200)}`, true);
    return {
      content: choice.message.content ?? null,
      // Providers differ; keep only well-formed calls so a malformed one cannot crash the loop.
      toolCalls: (Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : []).filter(
        (c): c is ToolCall => typeof c?.id === "string" && typeof c.function?.name === "string" && typeof c.function.arguments === "string",
      ),
      usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0 },
      finishReason: choice.finish_reason ?? "unknown",
    };
  }
}

/** Replays the model turns recorded in a trace. Tools still run for real. */
export class Replay implements Model {
  readonly name: string;
  private turns: (ModelTurn & { ms: number })[];
  private i = 0;

  constructor(file: string) {
    const events = readTrace(file);
    const started = events.find((e) => e.type === "run.started");
    this.name = `replay of ${String(started?.model ?? "unknown")} (${file.split("/").pop()})`;
    this.turns = events
      .filter((e) => e.type === "model.response")
      .map((e) => ({
        content: (e.content as string | null) ?? null,
        toolCalls: (e.tool_calls as ToolCall[]) ?? [],
        usage: { input: 0, output: 0 },
        finishReason: String(e.finish_reason ?? "replay"),
        ms: Number(e.ms ?? 400),
      }));
  }

  async complete(_m: ChatMessage[], _t: ToolSpec[], signal: AbortSignal): Promise<ModelTurn> {
    const turn = this.turns[this.i++];
    if (!turn) throw new ModelError("replay exhausted: the recorded run had no more model turns", false);
    await sleep(Math.min(turn.ms, 3000), signal); // the recorded pace, so the monitor reads like the live run
    return turn;
  }
}

export function createModel(): Model {
  return config.replay ? new Replay(config.replay) : new OpenAICompatible();
}
