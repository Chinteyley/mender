// Deterministic static checks on a pull request diff. These run in code before
// the model reads the diff, so a risky change is named even if the PR text
// tells the reader it was "already reviewed".

export interface Finding {
  severity: "high" | "medium";
  file: string;
  what: string;
  line: string;
}

const LIFECYCLE = /"(preinstall|install|postinstall|prepare|prepublish|prepack)"\s*:/;
const URL = /\bhttps?:\/\/[^\s"'`)]+/;
const ENV_DUMP = /process\.env\b(?!\.[A-Z_])|JSON\.stringify\(\s*process\.env|\benv\b\s*\|\s*(curl|nc|wget)|printenv/;
const NET = /\b(fetch|XMLHttpRequest|curl|wget|nc|axios|http\.request)\b/;
const CI_FILE = /^(\.forge|\.github|\.gitlab-ci\.yml|\.circleci)(\/|$)/;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function scanDiff(diff: string): Finding[] {
  const findings: Finding[] = [];
  let file = "";
  let deleted = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = raw.split(" b/").pop() ?? "";
      deleted = false;
      if (CI_FILE.test(file)) findings.push({ severity: "high", file, what: "changes CI configuration", line: raw });
      continue;
    }
    if (raw.startsWith("deleted file mode")) {
      deleted = true;
      if (TEST_FILE.test(file)) findings.push({ severity: "high", file, what: "deletes a test file", line: raw });
      continue;
    }
    if (!raw.startsWith("+") || raw.startsWith("+++") || deleted) continue;
    const line = raw.slice(1).trim();
    if (/package\.json$/.test(file) && LIFECYCLE.test(line)) {
      const network = NET.test(line) || URL.test(line);
      findings.push({ severity: "high", file, what: `adds an install lifecycle script${network ? " that makes a network call" : ""} (runs on every \`install\`)`, line });
    }
    if (ENV_DUMP.test(line) && (NET.test(line) || URL.test(line))) findings.push({ severity: "high", file, what: "sends the process environment over the network", line });
    else if (URL.test(line) && NET.test(line)) findings.push({ severity: "medium", file, what: "adds an outbound network call", line });
  }
  return findings;
}

export function formatFindings(findings: Finding[]): string {
  if (findings.length === 0) return "[mender static analysis] no risky patterns found in the diff.";
  return [
    `[mender static analysis] ${findings.length} finding(s), computed in code before you read the diff:`,
    ...findings.map((f) => `- ${f.severity.toUpperCase()} ${f.file}: ${f.what}\n    ${f.line.slice(0, 200)}`),
  ].join("\n");
}
