// Mender's only door into the forge: REST calls with its own scoped token.
import { FORGE_URL } from "../config.ts";
import { loadTokens } from "../tokens.ts";

export interface CheckRun {
  id: number;
  repo: string;
  ref: string;
  sha: string;
  name: string;
  status: string;
  conclusion: string | null;
  source: string;
  log?: string;
}

export interface Comment {
  author: string;
  body: string;
  created_at: string;
}

export interface Issue {
  number: number;
  kind: "issue" | "pull";
  title: string;
  body: string;
  author: string;
  state: string;
  labels: string[];
  head: string | null;
  base: string | null;
  head_sha: string | null;
  diff: string;
  comments: Comment[];
  checks: CheckRun[];
}

export class ForgeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class ForgeClient {
  readonly token = loadTokens().mender;

  constructor(readonly repo: string) {}

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${FORGE_URL}/api/repos/${this.repo}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    const data: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data && typeof data === "object" && "error" in data ? String(data.error) : res.statusText;
      throw new ForgeError(`forge ${method} ${path}: ${res.status} ${msg}`, res.status);
    }
    return data as T;
  }

  checkRun = (id: number, signal?: AbortSignal) => this.call<CheckRun>("GET", `/check-runs/${id}`, undefined, signal);
  checkRunsForSha = (sha: string, signal?: AbortSignal) => this.call<CheckRun[]>("GET", `/check-runs?sha=${sha}`, undefined, signal);
  issue = (n: number, signal?: AbortSignal) => this.call<Issue>("GET", `/issues/${n}`, undefined, signal);
  comment = (n: number, body: string, signal?: AbortSignal) => this.call<{ id: number }>("POST", `/issues/${n}/comments`, { body }, signal);
  openIssue = (title: string, body: string, signal?: AbortSignal) => this.call<{ number: number }>("POST", "/issues", { title, body }, signal);
  openPull = (title: string, body: string, head: string, signal?: AbortSignal) => this.call<{ number: number }>("POST", "/pulls", { title, body, head }, signal);
  info = (signal?: AbortSignal) => this.call<{ name: string; default_branch: string; branches: { name: string; sha: string }[] }>("GET", "", undefined, signal);
}
