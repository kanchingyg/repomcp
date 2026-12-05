import { execFile } from "node:child_process";
import { existsSync, lstatSync, openSync, closeSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { resolvePathUnderRepoRoot } from "./path-containment.js";
import { runCommand } from "./exec.js";
import type { RepomcpTool } from "./types.js";
import type { AdapterDiscovery, ToolHandler } from "./adapters/types.js";

const execFileAsync = promisify(execFile);

const IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".turbo", ".venv", "venv", "__pycache__", "target",
  "coverage", ".cache", ".wrangler", ".open-next", ".svelte-kit", ".parcel-cache", ".idea", ".vscode",
]);
const SECRET_FILE_RE =
  /(^|\/)(\.env(\..+)?|\.dev\.vars(\..+)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(pem|key|p12|pfx|keystore)|[^/]*(secret|credential)s?[^/]*\.(json|ya?ml|txt|env)|\.git-credentials)$/i;
const EXAMPLE_ENV_RE = /\.(example|sample|template)$/i;

const MAX_TREE_ENTRIES = 1000;
const DEFAULT_TREE_ENTRIES = 200;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_FILES = 20_000;

export function isSecretFile(relPath: string): boolean {
  const p = relPath.split(sep).join("/");
  if (EXAMPLE_ENV_RE.test(p)) return false;
  return SECRET_FILE_RE.test(p);
}

function toRel(root: string, abs: string): string {
  return relative(root, abs).split(sep).join("/") || ".";
}

function resolveContained(repoRoot: string, input: unknown, fallback = "."): string {
  const p = typeof input === "string" && input.trim() ? input.trim() : fallback;
  try {
    return resolvePathUnderRepoRoot(repoRoot, p);
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (/escapes repo root/.test(msg)) throw new Error(msg);
    throw new Error(`Path not found: ${p}`);
  }
}

function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function readHead(abs: string, maxBytes: number): Buffer {
  const fd = openSync(abs, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Walk files under dir (no symlink following), calling visit with repo-relative paths. */
function walkFiles(repoRoot: string, startAbs: string, visit: (abs: string, rel: string) => boolean | void, maxFiles: number): void {
  let count = 0;
  const stack = [startAbs];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort().reverse();
    } catch {
      continue;
    }
    for (const e of entries) {
      const abs = join(dir, e);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (IGNORE_DIRS.has(e)) continue;
        stack.push(abs);
      } else if (st.isFile()) {
        if (++count > maxFiles) return;
        if (visit(abs, toRel(repoRoot, abs)) === false) return;
      }
    }
  }
}

const LANG_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".rb": "Ruby",
  ".php": "PHP", ".cs": "C#", ".c": "C", ".h": "C", ".cpp": "C++", ".swift": "Swift",
  ".sh": "Shell", ".sql": "SQL", ".md": "Markdown", ".json": "JSON", ".yml": "YAML", ".yaml": "YAML",
  ".css": "CSS", ".html": "HTML", ".astro": "Astro", ".vue": "Vue", ".svelte": "Svelte", ".toml": "TOML",
};

async function git(repoRoot: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.fsmonitor=false", "-C", repoRoot, ...args], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

export type ScriptSource = { kind: "npm" | "make" | "cargo"; names: string[]; cwd: string; runner: string[] };

function detectPackageManager(dir: string, repoRoot: string): string {
  for (const d of [dir, repoRoot]) {
    if (existsSync(join(d, "bun.lock")) || existsSync(join(d, "bun.lockb"))) return "bun";
    if (existsSync(join(d, "pnpm-lock.yaml"))) return "pnpm";
    if (existsSync(join(d, "yarn.lock"))) return "yarn";
    if (existsSync(join(d, "package-lock.json"))) return "npm";
  }
  return "npm";
}

function readPackageScripts(dir: string): Record<string, string> {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    return pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  } catch {
    return {};
  }
}

function readMakeTargets(dir: string): string[] {
  for (const n of ["Makefile", "makefile", "GNUmakefile"]) {
    const p = join(dir, n);
    if (!existsSync(p)) continue;
    const out = new Set<string>();
    for (const m of readFileSync(p, "utf8").matchAll(/^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)/gm)) {
      if (!m[1].startsWith(".")) out.add(m[1]);
    }
    return [...out];
  }
  return [];
}

const CARGO_SUBCOMMANDS = ["build", "check", "test", "clippy", "run", "bench", "doc", "fmt"];

/** Scripts runnable in a directory: package.json scripts, Makefile targets, whitelisted cargo subcommands. */
export function listRunnableScripts(repoRoot: string, dirAbs: string): ScriptSource[] {
  const out: ScriptSource[] = [];
  const npmNames = Object.keys(readPackageScripts(dirAbs));
  if (npmNames.length > 0) {
    const pm = detectPackageManager(dirAbs, repoRoot);
    out.push({ kind: "npm", names: npmNames, cwd: dirAbs, runner: [pm, "run"] });
  }
  const make = readMakeTargets(dirAbs);
  if (make.length > 0) out.push({ kind: "make", names: make, cwd: dirAbs, runner: ["make"] });
  if (existsSync(join(dirAbs, "Cargo.toml"))) {
    out.push({ kind: "cargo", names: CARGO_SUBCOMMANDS, cwd: dirAbs, runner: ["cargo"] });
  }
  return out;
}

export type BuiltinDeps = {
  /** Live counts so repo_status can report how many tools exist vs are listed. */
  toolCounts?: () => { total: number; listed: number };
};

function tool(
  name: string,
  description: string,
  properties: Record<string, Record<string, unknown>>,
  required: string[],
  mutates: boolean,
  openWorld = false,
): RepomcpTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
    mutates,
    annotations: {
      readOnlyHint: !mutates,
      destructiveHint: mutates,
      idempotentHint: !mutates,
      openWorldHint: openWorld,
    },
  };
}

/** The always-available generic tools: repo_status, list_tree, read_file, search_code, run_script. */
export function discoverBuiltinTools(repoRoot: string, deps: BuiltinDeps = {}): AdapterDiscovery {
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};

  tools.push(
    tool(
      "repo_status",
      "Repository overview: git branch and working-tree changes, last commit, language breakdown, package manager, runnable scripts, and tool counts.",
      {},
      [],
      false,
    ),
  );
  handlers.repo_status = async () => {
    const [inside, symbolic, shortHead, porcelain, last] = await Promise.all([
      git(repoRoot, ["rev-parse", "--is-inside-work-tree"]),
      git(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]),
      git(repoRoot, ["rev-parse", "--short", "HEAD"]),
      git(repoRoot, ["status", "--porcelain=v1"]),
      git(repoRoot, ["log", "-1", "--format=%h %s (%cr)"]),
    ]);
    const branch = inside === null ? null : (symbolic ?? (shortHead ? `(detached ${shortHead.trim()})` : "(no commits)"));
    const changed = (porcelain ?? "").split("\n").filter(Boolean);
    const langs: Record<string, number> = {};
    let files = 0;
    walkFiles(repoRoot, repoRoot, (_abs, rel) => {
      files++;
      const lang = LANG_BY_EXT[extname(rel).toLowerCase()];
      if (lang) langs[lang] = (langs[lang] ?? 0) + 1;
    }, MAX_SEARCH_FILES);
    const scripts = listRunnableScripts(repoRoot, repoRoot).map((s) => ({
      kind: s.kind,
      runner: s.runner.join(" "),
      names: s.names.slice(0, 40),
      total: s.names.length,
    }));
    return {
      root: basename(repoRoot),
      git: branch === null
        ? { repository: false }
        : {
            repository: true,
            branch: branch.trim(),
            changedFiles: changed.length,
            changes: changed.slice(0, 30),
            lastCommit: (last ?? "").trim() || null,
          },
      files,
      languages: Object.fromEntries(Object.entries(langs).sort((a, b) => b[1] - a[1]).slice(0, 10)),
      packageManager: existsSync(join(repoRoot, "package.json")) ? detectPackageManager(repoRoot, repoRoot) : null,
      scripts,
      tools: deps.toolCounts?.() ?? null,
    };
  };

  tools.push(
    tool(
      "list_tree",
      "List files and directories under a repo-relative path (default: repo root). Skips node_modules, .git and build output.",
      {
        path: { type: "string", description: "Repo-relative directory (default '.')." },
        depth: { type: "number", description: "Max depth, 1-6 (default 2)." },
        max_entries: { type: "number", description: `Max entries, up to ${MAX_TREE_ENTRIES} (default ${DEFAULT_TREE_ENTRIES}).` },
      },
      [],
      false,
    ),
  );
  handlers.list_tree = (args) => {
    const start = resolveContained(repoRoot, args.path);
    if (!statSync(start).isDirectory()) throw new Error(`Not a directory: ${String(args.path)}`);
    const depth = clampInt(args.depth, 2, 1, 6);
    const maxEntries = clampInt(args.max_entries, DEFAULT_TREE_ENTRIES, 1, MAX_TREE_ENTRIES);
    const lines: string[] = [];
    let truncated = false;
    const walk = (dir: string, level: number): void => {
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const n of names) {
        if (lines.length >= maxEntries) {
          truncated = true;
          return;
        }
        const abs = join(dir, n);
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (IGNORE_DIRS.has(n)) continue;
          lines.push(`${toRel(repoRoot, abs)}/`);
          if (level < depth) walk(abs, level + 1);
        } else if (st.isFile()) {
          lines.push(toRel(repoRoot, abs));
        }
        if (truncated) return;
      }
    };
    walk(start, 1);
    return { path: toRel(repoRoot, start), entries: lines, truncated };
  };

  tools.push(
    tool(
      "read_file",
      `Read a text file inside the repo (size-capped, default ${DEFAULT_READ_BYTES} bytes, max ${MAX_READ_BYTES}). Refuses secret files (.env, keys) and binaries.`,
      {
        path: { type: "string", description: "Repo-relative file path." },
        start_line: { type: "number", description: "First line to return (1-based)." },
        end_line: { type: "number", description: "Last line to return (inclusive)." },
        max_bytes: { type: "number", description: "Byte cap for the returned text." },
      },
      ["path"],
      false,
    ),
  );
  handlers.read_file = (args) => {
    if (typeof args.path !== "string" || !args.path.trim()) throw new Error("path is required");
    const abs = resolveContained(repoRoot, args.path);
    const rel = toRel(repoRoot, abs);
    if (isSecretFile(rel)) throw new Error(`Refusing to read secret-bearing file: ${rel}`);
    const st = statSync(abs);
    if (!st.isFile()) throw new Error(`Not a file: ${rel}`);
    const maxBytes = clampInt(args.max_bytes, DEFAULT_READ_BYTES, 1, MAX_READ_BYTES);
    const head = readHead(abs, Math.min(st.size, MAX_READ_BYTES * 4));
    if (isBinary(head)) throw new Error(`Binary file, not readable as text: ${rel}`);
    let text = head.toString("utf8");
    const total = text.split("\n").length;
    const start = clampInt(args.start_line, 1, 1, Number.MAX_SAFE_INTEGER);
    const hasRange = args.start_line !== undefined || args.end_line !== undefined;
    if (hasRange) {
      const end = clampInt(args.end_line, Number.MAX_SAFE_INTEGER, start, Number.MAX_SAFE_INTEGER);
      text = text.split("\n").slice(start - 1, end).join("\n");
    }
    let truncated = st.size > head.length;
    if (Buffer.byteLength(text) > maxBytes) {
      text = Buffer.from(text).subarray(0, maxBytes).toString("utf8");
      truncated = true;
    }
    return { path: rel, size: st.size, totalLines: truncated ? undefined : total, truncated, content: text };
  };

  tools.push(
    tool(
      "search_code",
      "Search repository text files for a literal string (or regex). Returns file:line matches. Skips node_modules, build output and secret files.",
      {
        query: { type: "string", description: "Text to find (literal unless regex is true)." },
        path: { type: "string", description: "Repo-relative directory or file to search (default '.')." },
        regex: { type: "boolean", description: "Treat query as a JavaScript regular expression." },
        case_sensitive: { type: "boolean", description: "Case-sensitive match (default false)." },
        include: { type: "string", description: "Only files whose path ends with this suffix, e.g. '.ts'." },
        max_results: { type: "number", description: "Max matches, up to 200 (default 50)." },
      },
      ["query"],
      false,
    ),
  );
  handlers.search_code = (args) => {
    const query = typeof args.query === "string" ? args.query : "";
    if (!query) throw new Error("query is required");
    if (query.length > 200) throw new Error("query too long (max 200 chars)");
    const max = clampInt(args.max_results, 50, 1, 200);
    const flags = args.case_sensitive ? "" : "i";
    let re: RegExp;
    try {
      re = new RegExp(args.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
    } catch (e) {
      throw new Error(`Invalid regex: ${String((e as Error).message)}`);
    }
    const start = resolveContained(repoRoot, args.path);
    const include = typeof args.include === "string" ? args.include : "";
    const matches: { file: string; line: number; text: string }[] = [];
    let filesScanned = 0;
    let truncated = false;
    const scan = (abs: string, rel: string): boolean => {
      if (include && !rel.endsWith(include)) return true;
      if (isSecretFile(rel)) return true;
      let st;
      try {
        st = statSync(abs);
      } catch {
        return true;
      }
      if (st.size > MAX_SEARCH_FILE_BYTES) return true;
      let buf: Buffer;
      try {
        buf = readFileSync(abs);
      } catch {
        return true;
      }
      if (isBinary(buf)) return true;
      filesScanned++;
      const lines = buf.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          matches.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 240) });
          if (matches.length >= max) {
            truncated = true;
            return false;
          }
        }
      }
      return true;
    };
    const st = statSync(start);
    if (st.isFile()) scan(start, toRel(repoRoot, start));
    else walkFiles(repoRoot, start, scan, MAX_SEARCH_FILES);
    return { query, matches, filesScanned, truncated };
  };

  tools.push(
    tool(
      "run_script",
      "Run a script defined in the repo (package.json script, Makefile target, or a cargo build/check/test/clippy/run). Executes a process: requires --allow-write. Only names that exist in the repo are accepted.",
      {
        script: { type: "string", description: "Script or target name, e.g. 'test' or 'build'." },
        cwd: { type: "string", description: "Repo-relative directory holding the script (default: repo root). Use for monorepo packages." },
        args: { type: "array", items: { type: "string" }, description: "Extra arguments passed after the script name." },
        timeout_seconds: { type: "number", description: "Kill after this many seconds (default 120, max 600)." },
      },
      ["script"],
      true,
      true,
    ),
  );
  handlers.run_script = async (args) => {
    const script = typeof args.script === "string" ? args.script.trim() : "";
    if (!script) throw new Error("script is required");
    const dir = resolveContained(repoRoot, args.cwd);
    if (!statSync(dir).isDirectory()) throw new Error("cwd must be a directory");
    const sources = listRunnableScripts(repoRoot, dir);
    const hit = sources.find((s) => s.names.includes(script));
    if (!hit) {
      const known = sources.flatMap((s) => s.names.map((n) => `${s.kind}:${n}`)).slice(0, 40);
      throw new Error(`No script "${script}" in ${toRel(repoRoot, dir)}. Known: ${known.join(", ") || "none"}`);
    }
    const extra = Array.isArray(args.args) ? args.args.map(String) : [];
    for (const a of extra) if (a.includes("\0")) throw new Error("Invalid argument");
    const timeoutMs = clampInt(args.timeout_seconds, 120, 1, 600) * 1000;
    const argv = [...hit.runner, script, ...(extra.length ? (hit.kind === "npm" && hit.runner[0] !== "bun" && hit.runner[0] !== "yarn" ? ["--", ...extra] : extra) : [])];
    return runCommand(argv, { cwd: dir, timeoutMs });
  };

  return { tools, handlers };
}
