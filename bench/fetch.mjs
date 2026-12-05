// Shallow-clone the external corpus, pinned by commit, into CACHE (default /tmp/repomcp-bench-cache). Idempotent.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CACHE = process.env.BENCH_CACHE ?? "/tmp/repomcp-bench-cache";
export const corpus = JSON.parse(readFileSync(new URL("./corpus.json", import.meta.url), "utf8"));
const sh = (args, cwd) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: 600_000 });

export function clonePath(e) {
  return join(CACHE, e.repo.replace("/", "__") + "@" + e.sha.slice(0, 10));
}

export function fetchAll(only = []) {
  mkdirSync(CACHE, { recursive: true });
  for (const e of corpus) {
    if (only.length && !only.includes(e.name)) continue;
    const dir = clonePath(e);
    if (existsSync(join(dir, ".git"))) {
      if (e.path && !existsSync(join(dir, e.path))) { sh(["sparse-checkout", "add", e.path], dir); sh(["checkout", "-q", "FETCH_HEAD"], dir); }
      continue;
    }
    mkdirSync(dir, { recursive: true });
    sh(["init", "-q"], dir);
    sh(["remote", "add", "origin", `https://github.com/${e.repo}.git`], dir);
    // A big monorepo with a pinned subdirectory: blobless fetch, then only that directory is checked out.
    if (e.path) { sh(["config", "extensions.partialClone", "origin"], dir); sh(["sparse-checkout", "set", e.path], dir); }
    let r = sh(["fetch", "-q", "--depth", "1", ...(e.path ? ["--filter=blob:none"] : []), "origin", e.sha], dir);
    if (r.status === 0) r = sh(["checkout", "-q", "FETCH_HEAD"], dir);
    console.error(`${r.status === 0 ? "fetched" : "FAILED"} ${e.name}${r.status ? ": " + r.stderr.trim().slice(0, 200) : ""}`);
  }
}
if (process.argv[1] === new URL(import.meta.url).pathname) fetchAll(process.argv.slice(2));
