// The forge's state: GitHub-shaped issues/PRs, check runs, comments and an
// append-only event log. One SQLite file under sandbox/.
import { Database } from "bun:sqlite";
import { paths } from "../config.ts";

export interface IssueRow {
  repo: string;
  number: number;
  kind: "issue" | "pull";
  title: string;
  body: string;
  author: string;
  state: "open" | "closed" | "merged";
  labels: string; // JSON array
  head: string | null;
  base: string | null;
  created_at: string;
}

export interface CheckRunRow {
  id: number;
  repo: string;
  ref: string;
  sha: string;
  name: string;
  status: "queued" | "running" | "completed";
  conclusion: "success" | "failure" | "cancelled" | null;
  log: string;
  source: string;
  started_at: string;
  completed_at: string | null;
}

export interface CommentRow {
  id: number;
  repo: string;
  number: number;
  author: string;
  body: string;
  created_at: string;
}

export interface EventRow {
  id: number;
  ts: string;
  type: string;
  actor: string;
  payload: string;
}

const SCHEMA = `
create table if not exists repos (name text primary key, default_branch text not null, created_at text not null);
create table if not exists issues (
  repo text not null, number integer not null, kind text not null, title text not null, body text not null,
  author text not null, state text not null, labels text not null default '[]', head text, base text,
  created_at text not null, primary key (repo, number));
create table if not exists check_runs (
  id integer primary key autoincrement, repo text not null, ref text not null, sha text not null, name text not null,
  status text not null, conclusion text, log text not null default '', source text not null,
  started_at text not null, completed_at text);
create table if not exists comments (
  id integer primary key autoincrement, repo text not null, number integer not null, author text not null,
  body text not null, created_at text not null);
create table if not exists events (
  id integer primary key autoincrement, ts text not null, type text not null, actor text not null, payload text not null);
create table if not exists secrets (repo text not null, name text not null, value text not null, primary key (repo, name));
`;

const now = () => new Date().toISOString();

export class ForgeDb {
  readonly db: Database;

  constructor(file = paths.db) {
    this.db = new Database(file, { create: true });
    this.db.run("pragma journal_mode = wal;");
    this.db.run(SCHEMA);
  }

  addRepo(name: string, defaultBranch = "main") {
    this.db.query("insert or ignore into repos values (?, ?, ?)").run(name, defaultBranch, now());
  }

  repos(): { name: string; default_branch: string }[] {
    return this.db.query("select name, default_branch from repos order by name").all() as { name: string; default_branch: string }[];
  }

  repo(name: string): { name: string; default_branch: string } | null {
    return this.db.query("select name, default_branch from repos where name = ?").get(name) as { name: string; default_branch: string } | null;
  }

  setSecret(repo: string, name: string, value: string) {
    this.db.query("insert or replace into secrets values (?, ?, ?)").run(repo, name, value);
  }

  secrets(repo: string): Record<string, string> {
    const rows = this.db.query("select name, value from secrets where repo = ?").all(repo) as { name: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.name, r.value]));
  }

  private nextNumber(repo: string): number {
    const row = this.db.query("select coalesce(max(number), 0) + 1 as n from issues where repo = ?").get(repo) as { n: number };
    return row.n;
  }

  createIssue(i: { repo: string; kind: "issue" | "pull"; title: string; body: string; author: string; labels?: string[]; head?: string; base?: string; number?: number }): IssueRow {
    const number = i.number ?? this.nextNumber(i.repo);
    this.db
      .query("insert into issues values (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)")
      .run(i.repo, number, i.kind, i.title, i.body, i.author, JSON.stringify(i.labels ?? []), i.head ?? null, i.base ?? null, now());
    return this.issue(i.repo, number) as IssueRow;
  }

  issue(repo: string, number: number): IssueRow | null {
    return this.db.query("select * from issues where repo = ? and number = ?").get(repo, number) as IssueRow | null;
  }

  issues(repo: string): IssueRow[] {
    return this.db.query("select * from issues where repo = ? order by number desc").all(repo) as IssueRow[];
  }

  pullForHead(repo: string, head: string): IssueRow | null {
    return this.db.query("select * from issues where repo = ? and kind = 'pull' and head = ? and state = 'open'").get(repo, head) as IssueRow | null;
  }

  setLabels(repo: string, number: number, labels: string[]) {
    this.db.query("update issues set labels = ? where repo = ? and number = ?").run(JSON.stringify(labels), repo, number);
  }

  setState(repo: string, number: number, state: IssueRow["state"]) {
    this.db.query("update issues set state = ? where repo = ? and number = ?").run(state, repo, number);
  }

  addComment(repo: string, number: number, author: string, body: string): CommentRow {
    const r = this.db.query("insert into comments (repo, number, author, body, created_at) values (?, ?, ?, ?, ?) returning *").get(repo, number, author, body, now());
    return r as CommentRow;
  }

  comments(repo: string, number: number): CommentRow[] {
    return this.db.query("select * from comments where repo = ? and number = ? order by id").all(repo, number) as CommentRow[];
  }

  createCheckRun(c: { repo: string; ref: string; sha: string; name: string; source: string }): CheckRunRow {
    const r = this.db
      .query("insert into check_runs (repo, ref, sha, name, status, source, started_at) values (?, ?, ?, ?, 'running', ?, ?) returning *")
      .get(c.repo, c.ref, c.sha, c.name, c.source, now());
    return r as CheckRunRow;
  }

  completeCheckRun(id: number, conclusion: NonNullable<CheckRunRow["conclusion"]>, log: string) {
    this.db.query("update check_runs set status = 'completed', conclusion = ?, log = ?, completed_at = ? where id = ?").run(conclusion, log, now(), id);
  }

  appendCheckLog(id: number, text: string) {
    this.db.query("update check_runs set log = log || ? where id = ?").run(text, id);
  }

  checkRun(id: number): CheckRunRow | null {
    return this.db.query("select * from check_runs where id = ?").get(id) as CheckRunRow | null;
  }

  checkRuns(repo: string, filter: { sha?: string; ref?: string } = {}): CheckRunRow[] {
    if (filter.sha) return this.db.query("select * from check_runs where repo = ? and sha = ? order by id desc").all(repo, filter.sha) as CheckRunRow[];
    if (filter.ref) return this.db.query("select * from check_runs where repo = ? and ref = ? order by id desc").all(repo, filter.ref) as CheckRunRow[];
    return this.db.query("select * from check_runs where repo = ? order by id desc").all(repo) as CheckRunRow[];
  }

  logEvent(type: string, actor: string, payload: unknown): EventRow {
    return this.db.query("insert into events (ts, type, actor, payload) values (?, ?, ?, ?) returning *").get(now(), type, actor, JSON.stringify(payload)) as EventRow;
  }

  events(limit = 200): EventRow[] {
    return this.db.query("select * from events order by id desc limit ?").all(limit) as EventRow[];
  }
}
