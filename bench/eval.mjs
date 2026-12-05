// Sandbox-only eval: runs inspect --install, tools and one smoke call over a corpus of repos, prints a score table.
// --external runs the pinned public-repo benchmark instead.
// BIN=path/to/cli.js (default dist/cli.js)  CORPUS=dir[:dir...] holding the cloned repos  node bench/eval.mjs [name...]
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

const BIN = resolve(process.env.BIN ?? "dist/cli.js");
const CORPUS = (process.env.CORPUS ?? "/tmp/corpus").split(delimiter);
const NOT_A_FIT = new Set(["api-kit", "sql-hotroll", "roles"]);
const NAMES = "aws-bleed iam-tap flaredump portgraph pgcow otel-pocket pg-lock-xray worktree-boot agent-cassette mcp-crush dbwatch env-phantom wrangler-doctor wsl-shadow exports-shadow api-kit sql-hotroll roles fxapy swagger-petstore age black".split(" ");
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/;

const run = (args, timeout = 120_000) => {
  const t = Date.now();
  const r = spawnSync("node", [BIN, ...args], { encoding: "utf8", timeout });
  return { ms: Date.now() - t, code: r.status, out: `${r.stdout ?? ""}`, err: `${r.stderr ?? ""}` };
};

const args = process.argv.slice(2);
if (args.includes("--external")) {
  // Standardized external benchmark (bench/README.md): OUT=path/base writes base.json and base.md
  const { runExternal, report } = await import("./external.mjs");
  const res = await runExternal(BIN, args.filter((a) => !a.startsWith("--")));
  console.log(report(res, process.env.OUT));
  process.exit(res.metrics.promising ? 0 : 1);
}
const only = args;
const rows = [];
for (const name of only.length ? only : NAMES) {
  const dir = CORPUS.map((c) => join(c, name)).find(existsSync);
  if (!dir) continue;
  const ins = run(["inspect", dir, "--install", "--json"]);
  let v = {};
  try { v = JSON.parse(ins.out); } catch { /* not json: exit 1 */ }
  const tools = v.tools ?? [];
  const tl = run(["tools", dir]);
  const real = tools.some((t) => !t.name.startsWith("cli_"));
  let smoke = "-";
  const first = tools.find((t) => !t.mutates);
  if (first) {
    const c = run(["call", dir, first.name, "{}"]);
    const text = c.out + c.err;
    smoke = ANSI.test(text) ? "ansi" : c.code === 0 ? "ok" : /missing required/i.test(text) ? "args" : "err";
  }
  let score;
  if (NOT_A_FIT.has(name)) score = v.fit === false ? 3 : 0;
  else if (!v.fit || !tools.length) score = 0;
  else score = Math.min(3, 1 + (real || tools.length > 1 ? 1 : 0) + (smoke === "ok" || smoke === "args" ? 1 : 0));
  rows.push({ name, fit: v.fit ?? "?", kind: v.kind ?? "?", tools: tools.length, tok: Math.round(tl.out.length / 4), inspectMs: ins.ms, smoke, score });
}
console.table(rows);
const avg = rows.reduce((n, r) => n + r.score, 0) / (rows.length || 1);
console.log(`BIN=${BIN}\nscore ${rows.reduce((n, r) => n + r.score, 0)}/${rows.length * 3} (avg ${avg.toFixed(2)}), inspect total ${rows.reduce((n, r) => n + r.inspectMs, 0)}ms`);
