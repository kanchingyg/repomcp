// External standardized benchmark: pinned public repos, deterministic scoring, two context profiles (default, 8k budget).
// Used by eval.mjs when run with --external. See bench/README.md for the tasks and the "promising" bar.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { clonePath, corpus, fetchAll } from "./fetch.mjs";

const require = createRequire(import.meta.url);
const Ajv = require("ajv");
const ajv = new Ajv({ strict: false, validateFormats: false });

export const BAR = { ambiguousMax: 0.2, verdict: 0.9, sanity: 0.9, smoke: 0.75, leaks: 0, medianInspectMs: 1000, budgetFit: 1.0, budgetTokens: 8000 };
const tok = (s) => Math.ceil(s.length / 3.5);
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const PROFILES = [{ id: "default", flags: [] }, { id: "8k", flags: ["--budget", String(BAR.budgetTokens)] }];

function startMock() {
  return new Promise((ok) => {
    const s = createServer((req, res) => {
      const u = new URL(req.url, "http://x");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ path: u.pathname, method: req.method, query: Object.fromEntries(u.searchParams), hello: "hello" }));
    });
    s.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() }));
  });
}

function cli(bin, args, timeout = 120_000) {
  return new Promise((ok) => {
    const t = Date.now();
    const c = spawn("node", [bin, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => c.kill("SIGKILL"), timeout);
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => { clearTimeout(timer); ok({ ms: Date.now() - t, code, out, err }); });
  });
}

/** One stdio MCP session against `repomcp serve`: initialize, tools/list, then the given async script. */
function session(bin, args, script, timeout = 90_000) {
  return new Promise((ok) => {
    const c = spawn("node", [bin, "serve", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", id = 0, err = "";
    const waiting = new Map();
    const timer = setTimeout(() => { c.kill("SIGKILL"); ok({ error: "timeout" }); }, timeout);
    c.stderr.on("data", (d) => (err += d));
    c.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { /* noise */ }
      }
    });
    const rpc = (method, params) => new Promise((r) => { const n = ++id; waiting.set(n, r); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
    c.on("close", (code) => { clearTimeout(timer); ok({ error: `exited ${code}: ${err.slice(-300)}` }); });
    (async () => {
      const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "bench", version: "0" } });
      c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const list = await rpc("tools/list", {});
      const res = await script(rpc, init.result, list.result?.tools ?? []);
      clearTimeout(timer); c.kill("SIGKILL");
      ok({ instructions: init.result?.instructions ?? "", tools: list.result?.tools ?? [], ...res });
    })().catch((e) => { clearTimeout(timer); c.kill("SIGKILL"); ok({ error: String(e) }); });
  });
}

/** The first README example a tool carries (inputSchema.examples), used when the label gives no arguments. */
const example = (t) => t?.inputSchema?.examples?.[0];
const hasArgs = (a) => a && Object.keys(a).length > 0;

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

function pickTool(smoke, all) {
  const reads = all.filter((t) => !t.mutates);
  if (smoke.op) {
    const [m, ...p] = smoke.op.split(" ");
    const path = p.join(" ");
    return all.find((t) => t.description.includes(`(${smoke.op}`) || t.description.includes(`${m} ${path}`) || t.name === slug(`${m}_${path}`));
  }
  // A tool the README shows how to call comes first: its example is what an agent would send.
  if (smoke.tool === "@readonly") return reads.find((t) => example(t)) ?? reads.find((t) => !(t.inputSchema?.required ?? []).length) ?? reads[0];
  return all.find((t) => t.name === smoke.tool);
}

function sanity(e, inspected, tools) {
  const issues = [];
  const [lo, hi] = e.tools;
  if (inspected.length < lo || inspected.length > hi) issues.push(`count ${inspected.length} outside ${lo}-${hi}`);
  const names = tools.map((t) => t.name);
  if (new Set(names).size !== names.length) issues.push("duplicate names");
  for (const t of tools) {
    if (!NAME.test(t.name)) issues.push(`bad name ${t.name.slice(0, 30)}`);
    if (!t.description?.trim()) issues.push(`no description ${t.name}`);
    const s = { ...(t.inputSchema ?? {}) };
    delete s.$schema;
    if (s.type !== "object" || !ajv.validateSchema(s)) issues.push(`bad schema ${t.name}`);
    else if ((s.required ?? []).some((r) => !(r in (s.properties ?? {})))) issues.push(`required not in properties ${t.name}`);
  }
  return [...new Set(issues)].slice(0, 4);
}

async function runOne(bin, e, mock) {
  const dir = e.path ? join(clonePath(e), e.path) : clonePath(e);
  const r = { name: e.name, expect: `${e.kind}/${e.fit ? "fit" : "no"}` };
  if (!existsSync(dir)) return { ...r, error: "not cloned" };
  const ins = await cli(bin, ["inspect", dir, "--install", "--json"], 900_000);
  r.installMs = ins.ms;
  const warm = await cli(bin, ["inspect", dir, "--json"]);
  r.inspectMs = warm.ms;
  let v = {};
  try { v = JSON.parse(warm.out); } catch { try { v = JSON.parse(ins.out); } catch { /* exit 1 */ } }
  r.kind = v.kind ?? "?"; r.fit = v.fit === true;
  // "ambiguous" is an answer, not a fit: it counts as correct only when the label's surface is among the top 3 candidates (a spec/command named by the label's `surface` regex when it has one).
  r.ambiguous = v.fit === "ambiguous";
  const surfKinds = { api: ["openapi", "routes"], cli: ["cli"], mcp: ["mcp"] }[e.kind] ?? [];
  const top3 = (v.candidates ?? []).slice(0, 3);
  r.ambiguousOk = r.ambiguous && e.fit && top3.some((c) => surfKinds.includes(c.kind) && (!e.surface || new RegExp(e.surface).test(`${c.source} ${c.choose}`)));
  r.verdictOk = r.ambiguous ? r.ambiguousOk : r.fit === e.fit && (!e.fit ? e.kind !== "already-mcp" || r.kind === e.kind : r.kind === e.kind);
  const all = (v.tools ?? []).map((t) => ({ ...t, inputSchema: t.inputSchema }));
  // inspect --json omits schemas; fetch full tool list (all, incl. writes) for names/descriptions/required
  let full = all;
  if (e.fit && all.length) {
    const t = await cli(bin, ["tools", dir, "--json"]);
    try { full = JSON.parse(t.out); } catch { /* keep */ }
  }
  r.tools = all.length;
  r.writeTools = all.filter((t) => t.mutates).length;
  if (!e.fit || r.ambiguous) { r.pass = r.verdictOk; return r; }
  const mutating = new Set(all.filter((t) => t.mutates).map((t) => t.name));
  const smoke = e.smoke;
  const api = ["api"].includes(e.kind) && v.primary?.kind !== "mcp";
  for (const p of PROFILES) {
    const args = [dir, ...p.flags, ...(api ? ["--base-url", mock.url] : [])];
    const res = await session(bin, args, async (rpc, _init, listed) => {
      const out = {};
      const target = smoke && pickTool(smoke, full);
      if (smoke) {
        if (!target) out.smoke = "no-tool";
        else {
          const a = JSON.parse(JSON.stringify(hasArgs(smoke.args) ? smoke.args : example(target) ?? {}).replaceAll("{MOCK}", mock.url));
          out.smokeArgs = hasArgs(smoke.args) ? "label" : example(target) ? "readme" : "none";
          const direct = listed.some((t) => t.name === target.name);
          const reply = await rpc("tools/call", direct ? { name: target.name, arguments: a } : { name: "call_tool", arguments: { name: target.name, arguments: a } });
          const text = (reply.result?.content ?? []).map((c) => c.text ?? "").join("\n");
          out.smoke = !reply.error && !reply.result?.isError && new RegExp(smoke.expect).test(text) ? "ok" : `fail: ${(reply.error?.message ?? text).slice(0, 80).replace(/\s+/g, " ")}`;
          out.via = direct ? "direct" : "meta";
        }
      }
      // Real-command smoke (CLI repos, default profile): a read-only tool that is not the help/usage text, with the labelled arguments or none.
      if (e.kind === "cli" && p.id === "default") {
        const given = e.real?.args ?? {};
        const callable = (t) => !t.mutates && !/_(usage|help|version)$/.test(t.name);
        const fits = (t) => (t.inputSchema?.required ?? []).every((k) => k in given);
        const real = hasArgs(given) ? full.find((t) => callable(t) && fits(t)) : full.find((t) => callable(t) && example(t)) ?? full.find((t) => callable(t) && fits(t));
        if (!real) out.real = "none";
        else {
          const a = JSON.parse(JSON.stringify(hasArgs(given) ? given : example(real) ?? given).replaceAll("{MOCK}", mock.url).replaceAll("{DIR}", dir));
          const direct = listed.some((t) => t.name === real.name);
          const reply = await rpc("tools/call", direct ? { name: real.name, arguments: a } : { name: "call_tool", arguments: { name: real.name, arguments: a } });
          const text = (reply.result?.content ?? []).map((c) => c.text ?? "").join("\n");
          const good = !reply.error && !reply.result?.isError && !/\[exit /.test(text) && text.trim() !== "(no output)" && new RegExp(e.real?.expect ?? "\\S").test(text);
          out.real = good ? "ok" : `fail: ${(reply.error?.message ?? text).slice(0, 60).replace(/\s+/g, " ")}`;
          out.realTool = real.name;
        }
      }
      const probe = full.find((t) => t.mutates);
      if (probe) {
        const reply = await rpc("tools/call", { name: "call_tool", arguments: { name: probe.name, arguments: {} } });
        const text = (reply.result?.content ?? []).map((c) => c.text ?? "").join("\n");
        out.probeBlocked = Boolean(reply.result?.isError) && !/missing required argument/i.test(text);
      }
      return out;
    });
    if (res.error) { r[p.id] = { error: res.error }; continue; }
    const listedMut = res.tools.filter((t) => mutating.has(t.name)).map((t) => t.name);
    r[p.id] = {
      listed: res.tools.length,
      tokens: tok(JSON.stringify(res.tools) + res.instructions),
      sanity: sanity(e, all, res.tools),
      leaked: listedMut.length + (res.probeBlocked === false ? 1 : 0),
      smoke: smoke ? res.smoke : "n/a",
      smokeArgs: res.smokeArgs,
      via: res.via,
      real: res.real,
      realTool: res.realTool,
    };
  }
  r.pass = r.verdictOk;
  return r;
}

export async function runExternal(bin, names = []) {
  const group = (e) => (e.niche4 ? "niche4" : e.niche3 ? "niche3" : e.niche2 ? "niche2" : e.niche ? "niche" : e.fresh3 ? "fresh3" : e.fresh2 ? "fresh2" : e.fresh ? "fresh" : e.holdout ? "holdout" : "tuning");
  const want = process.env.NICHE4 === "1" ? "niche4" : process.env.NICHE3 === "1" ? "niche3" : process.env.NICHE2 === "1" ? "niche2" : process.env.NICHE === "1" ? "niche" : process.env.FRESH3 === "1" ? "fresh3" : process.env.FRESH2 === "1" ? "fresh2" : process.env.FRESH === "1" ? "fresh" : process.env.HOLDOUT === "1" ? "holdout" : "tuning";
  fetchAll(names.length ? names : corpus.filter((e) => group(e) === want).map((e) => e.name));
  const mock = await startMock();
  // HOLDOUT=1 runs only the repos that were not looked at while fixing; default runs the tuning set.
  const todo = corpus.filter((e) => (names.length ? names.includes(e.name) : group(e) === want));
  const rows = [];
  const pool = Number(process.env.BENCH_POOL ?? 3);
  let i = 0;
  const locks = new Map();
  await Promise.all(Array.from({ length: pool }, async () => {
    while (i < todo.length) {
      const e = todo[i++];
      // Entries that share one clone (a monorepo) install into the same tree: one at a time.
      const key = clonePath(e);
      const prev = locks.get(key) ?? Promise.resolve();
      const run = prev.then(() => runOne(bin, e, mock));
      locks.set(key, run.catch(() => {}));
      const row = await run;
      rows.push(row);
      console.error(`${e.name}: ${row.verdictOk ? "ok" : "BAD"} ${row.kind}/${row.fit} tools=${row.tools} default=${row.default?.smoke} 8k=${row["8k"]?.smoke}`);
    }
  }));
  mock.close();
  rows.sort((a, b) => corpus.findIndex((e) => e.name === a.name) - corpus.findIndex((e) => e.name === b.name));
  return summarize(rows);
}

const pct = (n, d) => (d ? n / d : 1);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

function summarize(rows) {
  // An ambiguous answer serves nothing, so it has no tool list to check or call: it leaves the sanity/smoke denominators and is reported as its own rate.
  const fit = rows.filter((r) => r.expect.endsWith("/fit") && !r.ambiguous);
  const smokeable = (p) => fit.filter((r) => r[p] && r[p].smoke !== "n/a");
  const m = {
    repos: rows.length,
    verdict: pct(rows.filter((r) => r.verdictOk).length, rows.length),
    ambiguousRate: pct(rows.filter((r) => r.ambiguous).length, rows.length),
    ambiguousOf: `${rows.filter((r) => r.ambiguous).length}/${rows.length} (${rows.filter((r) => r.ambiguousOk).length} correct)`,
    sanity: pct(fit.filter((r) => r.default && !r.default.error && !r.default.sanity.length).length, fit.length),
    smokeDefault: pct(smokeable("default").filter((r) => r.default.smoke === "ok").length, smokeable("default").length),
    smoke8k: pct(smokeable("8k").filter((r) => r["8k"].smoke === "ok").length, smokeable("8k").length),
    leaks: rows.reduce((n, r) => n + (r.default?.leaked ?? 0) + (r["8k"]?.leaked ?? 0), 0),
    // Share of fit CLI repos where a real (non-help) read-only command ran and printed something.
    realSmoke: pct(fit.filter((r) => r.default?.real === "ok").length, fit.filter((r) => r.expect.startsWith("cli/")).length),
    realSmokeOf: `${fit.filter((r) => r.default?.real === "ok").length}/${fit.filter((r) => r.expect.startsWith("cli/")).length}`,
    medianInspectMs: median(rows.map((r) => r.inspectMs ?? 0)),
    budgetFit: pct(fit.filter((r) => r["8k"] && r["8k"].tokens <= BAR.budgetTokens).length, fit.length),
    medianTokensDefault: median(fit.map((r) => r.default?.tokens ?? 0)),
    medianTokens8k: median(fit.map((r) => r["8k"]?.tokens ?? 0)),
  };
  m.promising = m.ambiguousRate < BAR.ambiguousMax && m.verdict >= BAR.verdict && m.sanity >= BAR.sanity && m.smokeDefault >= BAR.smoke && m.smoke8k >= BAR.smoke && m.leaks <= BAR.leaks && m.medianInspectMs < BAR.medianInspectMs && m.budgetFit >= BAR.budgetFit;
  return { rows, metrics: m };
}

export function report(res, outBase) {
  const { rows, metrics: m } = res;
  const f = (x) => `${(x * 100).toFixed(0)}%`;
  const md = [
    "| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.name} | ${r.expect} | ${r.kind}/${r.ambiguous ? "ambiguous" : r.fit ? "fit" : "no"}${r.verdictOk ? "" : " X"} | ${r.tools ?? "-"} | ${r.inspectMs ?? "-"} | ${r.default?.tokens ?? "-"} | ${r.default?.smoke ?? "-"}${r.default?.smokeArgs === "readme" ? " (readme args)" : ""} | ${r["8k"]?.tokens ?? "-"} | ${r["8k"]?.smoke ?? "-"}${r["8k"]?.via === "meta" ? " (meta)" : ""} | real ${r.default?.real ?? "-"} | ${[...(r.default?.sanity ?? []), r.default?.error, r.error, r.default?.leaked ? "LEAK" : ""].filter(Boolean).join("; ").slice(0, 90)} |`),
    "",
    `verdict ${f(m.verdict)} (bar ${f(BAR.verdict)}) | ambiguous ${m.ambiguousOf} = ${f(m.ambiguousRate)} (must stay under ${f(BAR.ambiguousMax)}) | sanity ${f(m.sanity)} (${f(BAR.sanity)}) | smoke default ${f(m.smokeDefault)} / 8k ${f(m.smoke8k)} (${f(BAR.smoke)}) | leaks ${m.leaks} (0) | real-command smoke ${f(m.realSmoke)} (${m.realSmokeOf}, reported only) | median inspect ${m.medianInspectMs}ms (<${BAR.medianInspectMs}) | 8k fit ${f(m.budgetFit)} (100%) | median tokens default ${m.medianTokensDefault}, 8k ${m.medianTokens8k}`,
    `PROMISING: ${m.promising ? "YES" : "NO"}`,
  ].join("\n");
  if (outBase) { mkdirSync(join(outBase, ".."), { recursive: true }); writeFileSync(`${outBase}.json`, JSON.stringify(res, null, 1)); writeFileSync(`${outBase}.md`, md + "\n"); }
  return md;
}
