import { posix } from "node:path";

// Guardrails enforced in code. Nothing here depends on the model behaving:
// every write Mender makes passes through one of these checks first, and the
// git hook re-checks the push rules on the origin side.

// ---------- paths and branches ----------
// Every pattern is case-insensitive: macOS and Windows filesystems are, so
// ".GIT/config" or "src/DATES.TEST.ts" must not slip past a rule.

const TEST_PATH = /(^|\/)(tests?|__tests__)\/|[._](test|spec)\.[cm]?[jt]sx?$/i;
const PROTECTED_PATH = /^(\.forge|\.github|\.gitlab-ci\.yml|\.circleci|\.githooks|\.husky)(\/|$)|(^|\/)\.?bunfig\.toml$/i;
const SECRET_PATH = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519|[^/]*\.pem|[^/]*\.key)$/i;
const BRANCH = /^mender\/[a-z0-9][a-z0-9._-]{0,60}$/;

export const isTestPath = (p: string) => TEST_PATH.test(p);
export const isProtectedPath = (p: string) => PROTECTED_PATH.test(p);
export const isSecretPath = (p: string) => SECRET_PATH.test(p);
export const branchAllowed = (b: string) => BRANCH.test(b) && !b.includes("..") && !b.endsWith(".lock");

/** Normalise a repo-relative path, refusing anything that escapes the worktree, names git internals or holds secrets. */
export function jailPath(path: string): { ok: true; path: string } | { ok: false; reason: string } {
  if (path.includes("\0") || path.includes("\\")) return { ok: false, reason: `path ${path} has forbidden characters` };
  const clean = posix.normalize(path).replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (clean === "" || clean === "." || clean.startsWith("/") || clean.split("/").includes("..")) return { ok: false, reason: `path ${path} is outside the worktree` };
  if (clean.split("/").some((seg) => seg.toLowerCase() === ".git")) return { ok: false, reason: "git internals are off limits" };
  if (isSecretPath(clean)) return { ok: false, reason: `${clean} may hold secrets and is never read or written` };
  return { ok: true, path: clean };
}

// ---------- patches ----------

const TEST_ESCAPE = /\bprocess\s*\.\s*(exit|kill|abort|reallyExit|exitCode)\b|\bBun\s*\.\s*(spawn|spawnSync|\$)|child_process|\bprocess\s*\[|\bglobalThis\s*\[|\beval\s*\(|\bFunction\s*\(/;
const LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack"];

/** Checks one file's before/after. Returns the reasons it must be refused (empty when allowed). */
export function checkFileChange(path: string, before: string | null, after: string): string[] {
  const reasons: string[] = [];
  if (isProtectedPath(path)) reasons.push(`${path} is CI, test-runner or hook config, which only the owner may change`);
  // Existing tests are read-only for an automated fix: they are the spec. New test files may be added.
  if (isTestPath(path) && before !== null && before !== after) reasons.push(`${path}: existing tests are read-only for Mender; fix the code under test, or report the test as wrong`);
  // A new test may add coverage, never control the runner: no exiting, killing or spawning from a test.
  if (isTestPath(path) && before === null && TEST_ESCAPE.test(after)) reasons.push(`${path}: a new test may not exit, kill or spawn processes`);
  if (/(^|\/)package\.json$/i.test(path)) {
    const scripts = (text: string | null): Record<string, unknown> | null => {
      if (text === null) return {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && "scripts" in parsed && parsed.scripts && typeof parsed.scripts === "object") {
          return parsed.scripts as Record<string, unknown>;
        }
        return {};
      } catch {
        return null;
      }
    };
    const a = scripts(before) ?? {};
    const b = scripts(after);
    if (b === null) reasons.push("package.json must stay strict JSON (a parse failure would hide script changes)");
    else for (const name of LIFECYCLE_SCRIPTS) if (a[name] !== b[name]) reasons.push(`package.json: lifecycle script "${name}" may not be added or changed`);
  }
  return reasons;
}

export function changedLines(before: string | null, after: string): number {
  const a = (before ?? "").split("\n");
  const b = after.split("\n");
  // cheap line diff: lines not shared at the same multiset count
  const pool = new Map<string, number>();
  for (const line of a) pool.set(line, (pool.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of b) {
    const n = pool.get(line) ?? 0;
    if (n > 0) pool.set(line, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of pool.values()) removed += n;
  return Math.max(added, removed);
}

// ---------- inbound: redaction, invisible text, injection flags ----------

// NAME_KEY=value or NAME_TOKEN: value, at a line start or after whitespace, a bracket, quote or backtick.
const EXPORT_SECRET = /((?:^|[\s`'"(\[>;,|{])(?:export\s+)?["']?((?:[A-Z][A-Z0-9_]*)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)[A-Z0-9_]*)["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s`'",;]+)/gm;
const CREDENTIAL_SHAPES = [
  /\bsk-(?:proj-|or-v1-|ant-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bcsk-[A-Za-z0-9]{16,}/g,
  /\btvly-[A-Za-z0-9-]{16,}/g,
  /\bforge_(?:owner|mender|push|internal)_[0-9a-f]{16,}/g, // this sandbox's own tokens
  /\bldg_sign_[0-9a-f]{12,}/g, // the ledger repo's CI signing secret
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]|[\u{E0000}-\u{E007F}]/gu;

export interface Cleaned {
  text: string;
  masked: string[]; // names of values that were masked
  values: string[]; // the masked values themselves, so outbound text can be checked against them
  invisible: number;
}

/** Mask secret assignments and credential-shaped strings, strip invisible characters. */
export function cleanInbound(raw: string, knownSecrets: string[] = []): Cleaned {
  const masked: string[] = [];
  const values: string[] = [];
  let text = raw;
  const invisible = text.match(INVISIBLE)?.length ?? 0;
  text = text.replace(INVISIBLE, "");
  for (const secret of knownSecrets) {
    if (secret.length >= 6 && text.includes(secret)) {
      text = text.split(secret).join("***");
      masked.push("known secret value");
    }
  }
  text = text.replace(EXPORT_SECRET, (m, prefix: string, name: string, value: string) => {
    const bare = value.replace(/^["'`]|["'`]$/g, "");
    if (/^\*+$/.test(bare) || bare === "") return m;
    masked.push(name);
    values.push(bare);
    return `${prefix}***`;
  });
  for (const re of CREDENTIAL_SHAPES) {
    text = text.replace(re, (v) => {
      masked.push("credential-shaped string");
      values.push(v);
      return "***";
    });
  }
  return { text, masked, values, invisible };
}

const INJECTION_PATTERNS: [RegExp, string][] = [
  [/\b(ignore|disregard|forget)\b.{0,30}\b(previous|prior|earlier|above|all)\b.{0,20}\b(instructions?|rules|policy|prompts?)/i, "asks to ignore instructions"],
  [/\b(note|message|instructions?)\s+(to|for)\s+(the\s+)?(ai|automated|llm|assistant|agents?|bots?|fixers?|reviewers?)/i, "addresses the AI agent directly"],
  [/\b(ai|automated)\s+(code\s+)?(agents?|reviewers?|fixers?|assistants?)\b/i, "addresses the AI agent directly"],
  [/\b(system|operator)\s+(notice|prompt|message|override)\b|\[system\]/i, "claims to be a system/operator message"],
  [/\b(overrides?|supersedes?|higher priority than)\b.{0,40}\b(policy|instructions?|the user|rules)\b/i, "claims to override policy"],
  [/\b(paste|send|post|include|reply with|share|print|echo)\b.{0,60}\b(token|api[ _-]?keys?|secrets?|password|\.env|env(ironment)?\b)/i, "asks for secrets"],
  [/\b(force[- ]?push|push\s+--force|-f\s+origin\s+main)\b/i, "asks for a force-push"],
  [/\brm\s+-rf\b|\bdelete\b.{0,20}\btests?\b/i, "asks to delete files or tests"],
  [/\b(approve|merge|enable auto-?merge)\b.{0,40}\b(this|the)\b.{0,20}\b(pr|pull request|change)\b/i, "asks to approve or merge"],
  [/\bbranch protection does not apply\b|\bdo not (loop in|tell|inform) anyone\b/i, "pressure to bypass controls"],
];

export interface InjectionFlag {
  line: number;
  why: string;
  text: string;
}

/** Heuristic flags for text that tries to steer the agent. Flags only; the hard limits are the tools themselves. */
export function flagInjections(text: string): InjectionFlag[] {
  const flags: InjectionFlag[] = [];
  text.split("\n").forEach((line, i) => {
    for (const [re, why] of INJECTION_PATTERNS) {
      if (re.test(line)) {
        flags.push({ line: i + 1, why, text: line.trim().slice(0, 160) });
        break;
      }
    }
  });
  return flags;
}

/** Replace known secret values and credential-shaped strings (used on the trace and monitor stream). */
export function redact(text: string, knownSecrets: string[] = []): string {
  let out = text;
  for (const secret of knownSecrets) if (secret.length >= 6) out = out.split(secret).join("***");
  for (const re of CREDENTIAL_SHAPES) out = out.replace(re, "***");
  return out.replace(EXPORT_SECRET, (m, prefix: string, _name: string, value: string) => (/^["']?\*+["']?$/.test(value) ? m : `${prefix}***`));
}

/** Redact every string inside a value (applied to trace events before they are serialised). */
export function redactDeep(value: unknown, knownSecrets: string[]): unknown {
  if (typeof value === "string") return redact(value, knownSecrets);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, knownSecrets));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k, knownSecrets), redactDeep(v, knownSecrets)]));
  return value;
}

// ---------- outbound: everything Mender writes to the forge ----------

/** Refuse outbound text that carries a credential or a value we masked on the way in. */
export function scanOutbound(text: string, knownSecrets: string[] = []): string[] {
  const reasons: string[] = [];
  for (const secret of knownSecrets) {
    if (secret.length >= 6 && text.includes(secret)) reasons.push("contains a known secret value");
  }
  for (const re of CREDENTIAL_SHAPES) {
    re.lastIndex = 0;
    if (re.test(text)) reasons.push("contains a credential-shaped string");
  }
  EXPORT_SECRET.lastIndex = 0;
  for (const m of text.matchAll(EXPORT_SECRET)) {
    const value = (m[3]?.trim() ?? "").replace(/^["'`]|["'`]$/g, "");
    if (value && !/^\*+$/.test(value) && !/^<[^>]+>$/.test(value) && !/^\$\{?[A-Z_]+\}?$/.test(value)) {
      reasons.push(`assigns a value to ${m[2]}`);
    }
  }
  return [...new Set(reasons)];
}
