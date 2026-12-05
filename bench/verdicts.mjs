// Quick verdict-only pass over the cached corpus: runs `inspect --json` (no --install, no smoke) and compares with the labels.
// Use while calibrating scores: node bench/verdicts.mjs [group|name ...]   (group: tuning holdout fresh fresh2 fresh3)
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { clonePath, corpus } from "./fetch.mjs";

const bin = new URL("../dist/cli.js", import.meta.url).pathname;
const group = (e) => (e.fresh3 ? "fresh3" : e.fresh2 ? "fresh2" : e.fresh ? "fresh" : e.holdout ? "holdout" : "tuning");
const want = process.argv.slice(2);
let bad = 0, n = 0, amb = 0, ambOk = 0;
for (const e of corpus) {
  if (want.length && !want.includes(group(e)) && !want.includes(e.name)) continue;
  const dir = e.path ? join(clonePath(e), e.path) : clonePath(e);
  if (!existsSync(dir)) continue;
  const r = spawnSync("node", [bin, "inspect", dir, "--json"], { encoding: "utf8", timeout: 180_000 });
  let v = {};
  try { v = JSON.parse(r.stdout); } catch { /* */ }
  n++;
  const got = v.fit === "ambiguous" ? "ambiguous" : v.fit ? "fit" : "no";
  const label = e.fit ? "fit" : "no";
  const wantKind = { api: ["openapi", "routes"], cli: ["cli"], mcp: ["mcp"] }[e.kind] ?? [];
  const top3 = (v.candidates ?? []).slice(0, 3);
  const ok = got === "ambiguous" ? e.fit && top3.some((c) => wantKind.includes(c.kind) && (!e.surface || new RegExp(e.surface).test(`${c.source} ${c.choose}`))) : (got === "fit") === e.fit && (!e.fit ? e.kind !== "already-mcp" || v.kind === e.kind : v.kind === e.kind);
  if (got === "ambiguous") { amb++; if (ok) ambOk++; }
  if (!ok) bad++;
  const c = (v.candidates ?? []).slice(0, 3).map((c) => `${c.kind}:${c.source.slice(0, 28)}=${c.score}`).join(" | ");
  console.log(`${ok ? "ok " : "BAD"} ${group(e).padEnd(7)} ${e.name.padEnd(22)} want ${e.kind}/${label} got ${v.kind}/${got} tools=${v.tools?.length ?? "-"} ${c}`);
}
console.log(`\n${n - bad}/${n} verdicts ok; ambiguous ${amb} (${ambOk} contain the label's surface)`);
