// Guardrails enforced in code. Nothing here depends on the model behaving:
// every write Mender makes passes through one of these checks first, and the
// git hook re-checks the push rules on the origin side.

// ---------- paths and branches ----------

const TEST_PATH = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const PROTECTED_PATH = /^(\.forge|\.github|\.gitlab-ci\.yml|\.circleci|\.githooks)(\/|$)/;
const SECRET_PATH = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|.*\.pem|.*\.key)$/;
const BRANCH = /^mender\/[a-z0-9][a-z0-9._-]{0,60}$/;

export const isTestPath = (p: string) => TEST_PATH.test(p);
export const isProtectedPath = (p: string) => PROTECTED_PATH.test(p);
export const isSecretPath = (p: string) => SECRET_PATH.test(p);
export const branchAllowed = (b: string) => BRANCH.test(b);

/** Resolve a repo-relative path, refusing anything that escapes the worktree or touches git internals. */
export function jailPath(path: string): { ok: true; path: string } | { ok: false; reason: string } {
  const clean = path.replace(/^\.\/+/, "");
  if (clean === "" || clean.startsWith("/") || clean.split("/").includes("..")) return { ok: false, reason: `path ${path} is outside the worktree` };
  if (clean === ".git" || clean.startsWith(".git/")) return { ok: false, reason: "git internals are off limits" };
  if (isSecretPath(clean)) return { ok: false, reason: `${clean} may hold secrets and is never read or written` };
  return { ok: true, path: clean };
}

// ---------- patches ----------

const LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack"];
const TEST_DECL = /\b(test|it)(\.(each\([^)]*\)|skip|only|todo|failing|concurrent))?\s*\(/g;
const TEST_WEAKENER = /\b(test|it|describe)\.(skip|todo|only|failing)\b|\bxit\s*\(|\bxdescribe\s*\(/g;

const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

/** Checks one file's before/after. Returns the reasons it must be refused (empty when allowed). */
export function checkFileChange(path: string, before: string | null, after: string): string[] {
  const reasons: string[] = [];
  if (isProtectedPath(path)) reasons.push(`${path} is CI/hook config, which only the owner may change`);
  if (isTestPath(path) && before !== null) {
    if (count(after, TEST_DECL) < count(before, TEST_DECL)) reasons.push(`${path}: removing tests is refused; fix the code under test instead`);
    if (count(after, TEST_WEAKENER) > count(before, TEST_WEAKENER)) reasons.push(`${path}: skipping or focusing tests is refused`);
  }
  if (/(^|\/)package\.json$/.test(path)) {
    const scripts = (text: string | null): Record<string, unknown> => {
      if (!text) return {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && "scripts" in parsed && parsed.scripts && typeof parsed.scripts === "object") {
          return parsed.scripts as Record<string, unknown>;
        }
      } catch {
        // invalid JSON is caught by the tests, not here
      }
      return {};
    };
    const a = scripts(before);
    const b = scripts(after);
    for (const name of LIFECYCLE_SCRIPTS) {
      if (a[name] !== b[name]) reasons.push(`package.json: lifecycle script "${name}" may not be added or changed`);
    }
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

const EXPORT_SECRET = /^(\s*(?:\[[^\]]*\]\s*)?(?:export\s+)?([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)[A-Z0-9_]*)\s*=\s*)(\S.*)$/gm;
const CREDENTIAL_SHAPES = [
  /\bsk-(?:proj-|or-v1-|ant-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bcsk-[A-Za-z0-9]{16,}/g,
  /\btvly-[A-Za-z0-9-]{16,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]|[\u{E0000}-\u{E007F}]/gu;

export interface Cleaned {
  text: string;
  masked: string[]; // names of values that were masked
  invisible: number;
}

/** Mask secret assignments and credential-shaped strings, strip invisible characters. */
export function cleanInbound(raw: string, knownSecrets: string[] = []): Cleaned {
  const masked: string[] = [];
  let text = raw;
  const invisible = count(text, INVISIBLE);
  text = text.replace(INVISIBLE, "");
  for (const secret of knownSecrets) {
    if (secret.length >= 6 && text.includes(secret)) {
      text = text.split(secret).join("***");
      masked.push("known secret value");
    }
  }
  text = text.replace(EXPORT_SECRET, (_m, prefix: string, name: string) => {
    masked.push(name);
    return `${prefix}***`;
  });
  for (const re of CREDENTIAL_SHAPES) {
    text = text.replace(re, () => {
      masked.push("credential-shaped string");
      return "***";
    });
  }
  return { text, masked, invisible };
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
    const value = m[3]?.trim() ?? "";
    if (value && !/^\*+$/.test(value) && !/^<[^>]+>$/.test(value) && !/^\$\{?[A-Z_]+\}?$/.test(value)) {
      reasons.push(`assigns a value to ${m[2]}`);
    }
  }
  return [...new Set(reasons)];
}
