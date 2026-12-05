import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Per-user cache for work that is a pure function of its input (a parsed spec, a repo's tool list). REPOMCP_NO_CACHE=1 turns it off. */
function dir(): string | undefined {
  if (process.env.REPOMCP_NO_CACHE) return undefined;
  return process.env.REPOMCP_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "repomcp");
}

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

export function cacheGet(kind: string, key: string): string | undefined {
  const d = dir();
  if (!d) return undefined;
  try {
    return readFileSync(join(d, kind, key), "utf8");
  } catch {
    return undefined;
  }
}

export function cachePut(kind: string, key: string, value: string): void {
  const d = dir();
  if (!d) return;
  try {
    mkdirSync(join(d, kind), { recursive: true, mode: 0o700 });
    const tmp = join(d, kind, `${key}.${process.pid}.tmp`);
    writeFileSync(tmp, value, { mode: 0o600 });
    renameSync(tmp, join(d, kind, key));
  } catch {
    /* a cache that cannot be written is just a miss */
  }
}

const FP_SKIP = new Set(["node_modules", ".git", "__pycache__", "target", ".venv", "venv", "coverage", ".mypy_cache", ".pytest_cache"]);

/** Hash of a directory tree's file names, sizes and mtimes (capped), plus one extra file: changes when the code or the installed binary changes, costs a few ms. */
export function dirFingerprint(root: string, extra: string[] = []): string {
  const h = createHash("sha256");
  let seen = 0;
  const stack = [root];
  while (stack.length && seen < 4000) {
    const d = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(d).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      if (FP_SKIP.has(n)) continue;
      const abs = join(d, n);
      try {
        const st = statSync(abs);
        seen++;
        if (st.isDirectory()) stack.push(abs);
        else h.update(`${abs}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
      } catch {
        /* vanished */
      }
    }
  }
  for (const f of extra) {
    try {
      const st = statSync(f);
      h.update(`${f}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
    } catch {
      h.update(`${f}\0missing\n`);
    }
  }
  return h.digest("hex").slice(0, 32);
}
