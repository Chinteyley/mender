// Shared look for the forge UI and the Mender monitor: dark, high contrast.
export const CSS = `
:root {
  --bg: #0a0c0f; --panel: #11151a; --panel-2: #161b21; --line: #252c35;
  --text: #f3f6f9; --dim: #b4bfcb; --faint: #7d8896;
  --red: #ff5c5c; --red-bg: #2a1214; --green: #3ee08f; --green-bg: #0f2a1d;
  --amber: #ffb84d; --amber-bg: #2b2110; --blue: #74b9ff; --violet: #b39dff;
  --mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace;
  --sans: Inter, "SF Pro Text", ui-sans-serif, system-ui, -apple-system, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }
a { color: var(--blue); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre, .mono { font-family: var(--mono); font-size: 12.5px; }
pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
header.top { display: flex; align-items: center; gap: 12px; padding: 14px 24px; border-bottom: 1px solid var(--line); background: var(--panel); }
header.top .brand { font-weight: 700; letter-spacing: -0.01em; }
header.top .crumb { color: var(--dim); }
main { padding: 24px; max-width: 1240px; margin: 0 auto; }
h1 { font-size: 22px; margin: 0 0 4px; letter-spacing: -0.015em; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim); margin: 28px 0 10px; font-weight: 600; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
.rows > * { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-top: 1px solid var(--line); }
.rows > *:first-child { border-top: 0; }
.dim { color: var(--dim); } .faint { color: var(--faint); }
.pill { display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid transparent; white-space: nowrap; }
.pill.red { color: var(--red); background: var(--red-bg); border-color: #5a2226; }
.pill.green { color: var(--green); background: var(--green-bg); border-color: #1d5a3c; }
.pill.amber { color: var(--amber); background: var(--amber-bg); border-color: #5a4320; }
.pill.blue { color: var(--blue); background: #0f1d2b; border-color: #23415e; }
.pill.gray { color: var(--dim); background: var(--panel-2); border-color: var(--line); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; display: inline-block; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
@media (max-width: 900px) { .grid2 { grid-template-columns: 1fr; } }
.diff { padding: 12px 14px; overflow-x: auto; }
.diff .add { color: var(--green); } .diff .del { color: var(--red); } .diff .hunk { color: var(--violet); } .diff .meta { color: var(--faint); }
.log { padding: 14px; max-height: 70vh; overflow: auto; }
.body { padding: 14px; }
.grow { flex: 1; min-width: 0; }
.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

export const esc = (s: unknown) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export function ago(iso: string | null | undefined): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}
