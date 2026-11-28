// Every path, port, limit and model setting in one place. Values come from the
// environment (see .env.example) with defaults that run the local sandbox.
import { join, resolve } from "node:path";

const env = process.env;
/** A numeric setting; anything that is not a finite positive number falls back to the default (a NaN cap would disable it). */
const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v === undefined || v === "" || !Number.isFinite(n) || n <= 0 ? d : n;
};

export const ROOT = resolve(import.meta.dir, "..");
export const SANDBOX = resolve(env.MENDER_SANDBOX_DIR ?? join(ROOT, "sandbox"));
export const TRACES = resolve(env.MENDER_TRACES_DIR ?? join(ROOT, "traces"));

export const paths = {
  db: join(SANDBOX, "forge.db"),
  git: join(SANDBOX, "git"),
  ci: join(SANDBOX, "ci"),
  work: join(SANDBOX, "work"),
  tokens: join(SANDBOX, "tokens.json"),
  agentState: join(SANDBOX, "agent-state.json"),
};

export const FORGE_PORT = num(env.FORGE_PORT, 4100);
export const AGENT_PORT = num(env.MENDER_PORT, 4200);
export const FORGE_URL = `http://127.0.0.1:${FORGE_PORT}`;
export const AGENT_URL = `http://127.0.0.1:${AGENT_PORT}`;

export const model = {
  baseUrl: (env.MENDER_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
  apiKey: env.MENDER_API_KEY ?? env.OPENAI_API_KEY ?? "",
  name: env.MENDER_MODEL ?? "gpt-5.4-mini",
  reasoning: env.MENDER_REASONING ?? "",
  // USD per 1M tokens, used for the live cost meter and the cost cap.
  priceIn: num(env.MENDER_PRICE_IN, 0.75),
  priceOut: num(env.MENDER_PRICE_OUT, 4.5),
  // A trace file whose recorded model turns are replayed instead of calling a model.
  replay: env.MENDER_REPLAY ?? "",
  timeoutMs: num(env.MENDER_MODEL_TIMEOUT_MS, 90_000),
};

export const limits = {
  maxSteps: num(env.MENDER_MAX_STEPS, 40),
  maxCostUsd: num(env.MENDER_MAX_COST_USD, 0.5),
  maxMinutes: num(env.MENDER_MAX_MINUTES, 12),
  maxPatchFiles: 4,
  maxPatchLines: 80,
  maxPatchAttempts: 3,
  maxComments: 3,
  maxIssues: 1,
  testTimeoutMs: num(env.MENDER_TEST_TIMEOUT_MS, 120_000),
  ciWaitMs: 180_000,
  toolResultChars: 12_000,
};
