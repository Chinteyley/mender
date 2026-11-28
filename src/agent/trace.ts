// The audit trail: one append-only JSONL file per run under traces/. Every model
// turn, tool call, policy verdict and result is written before it is acted on,
// and the same events feed the live monitor.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TRACES } from "../config.ts";

export interface TraceEvent {
  ts: string;
  run: string;
  seq: number;
  type: string;
  [key: string]: unknown;
}

type Listener = (e: TraceEvent) => void;
const listeners = new Set<Listener>();

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export class Trace {
  readonly file: string;
  private seq = 0;

  constructor(
    readonly run: string,
    private readonly scrub: (line: string) => string = (line) => line,
  ) {
    mkdirSync(TRACES, { recursive: true });
    this.file = join(TRACES, `${run}.jsonl`);
  }

  emit(type: string, data: Record<string, unknown> = {}): TraceEvent {
    // Credentials are scrubbed before the event is written or streamed, so even a
    // blocked comment that tried to carry one leaves no copy in the audit trail.
    const line = this.scrub(JSON.stringify({ ts: new Date().toISOString(), run: this.run, seq: ++this.seq, type, ...data }));
    appendFileSync(this.file, `${line}\n`);
    const e = JSON.parse(line) as TraceEvent;
    for (const l of listeners) {
      try {
        l(e);
      } catch {
        listeners.delete(l); // a closed monitor tab must never break a run
      }
    }
    return e;
  }
}

export function readTrace(file: string): TraceEvent[] {
  if (!existsSync(file)) throw new Error(`no trace at ${file}`);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TraceEvent);
}

export function traceFile(run: string) {
  return join(TRACES, `${run}.jsonl`);
}

/** Every run on disk, newest first. */
export function listRuns(): string[] {
  if (!existsSync(TRACES)) return [];
  return readdirSync(TRACES)
    .filter((f) => f.startsWith("run-") && f.endsWith(".jsonl"))
    .map((f) => f.replace(/\.jsonl$/, ""))
    .sort()
    .reverse();
}
