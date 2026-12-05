import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { exitNote, runBinaryAsync } from "../adapters/cli-crawler.js";
import type { RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import type { DeclaredCli } from "./cli.js";
import { SAFE_BIN, cliSurface, readmeText } from "./cli.js";
import { staticOptions, toNodes, type StaticCmd } from "./static-opts.js";
import { handRolledSpec, langOf, promptCause, readsArgv, usageLine } from "./handrolled.js";
import { addNote, commandNames, examplesFor, exampleSuffix, freeExamples, taskExamples } from "./examples.js";
import { discoveryFromNodes } from "../adapters/cli-crawler.js";
import type { Surface } from "./types.js";

/**
 * The smallest repos: a lone script with an argument parser, a Makefile, a justfile, a package.json with scripts.
 * No manifest declares a command, but each of these is a perfectly good set of tools.
 */
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "target", "vendor", "__pycache__", "tests", "test", "examples", "example", "fixtures", "docs", "e2e", "testdata", "migrations"]);
const NOT_ENTRY = /^(setup|conftest|__init__|__main__|manage|noxfile|fabfile|tasks|webpack\.config|vite\.config|rollup\.config|jest\.config|eslint\.config|babel\.config|gulpfile|gruntfile)\.|^test_|_test\.|\.test\.|\.spec\.|\.config\./i;

export type ScriptFile = { root: string; file: string; rel: string; interpreter: string; bin: string; signals: string[]; stem: string; /** A script meant to be run (shebang or executable) that has no option parser: one tool with free arguments, only inside a script collection. */ bare?: boolean; /** The script reads sys.argv / process.argv / $1 itself. */ handRolled?: boolean; /** It has a shebang or is executable: meant to be run, not just a module. */ meant?: boolean; /** Its own usage string, program name removed. */ usage?: string; /** Why it cannot be driven: it waits for a person to type. */ interactive?: string; /** Options read from the source text; present means the script never has to run to be described. */ spec?: StaticCmd };

const read = (f: string, max = 200_000) => {
  try {
    return readFileSync(f, "utf8").slice(0, max);
  } catch {
    return "";
  }
};

/**
 * Runnable scripts with command-line options. Options are read from the source (static-opts.ts), so describing a script never runs it.
 * A script whose options cannot be read statically is served only after --install, and only when it answers --help safely.
 */
export function findScripts(root: string): { found: ScriptFile[]; unsafe: string[]; bare: ScriptFile[]; interactive: ScriptFile[] } {
  const found: ScriptFile[] = [];
  const bare: ScriptFile[] = [];
  const interactive: ScriptFile[] = [];
  const unsafe: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e) || e.startsWith(".")) continue;
      const abs = join(dir, e);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < 2) walk(abs, depth + 1);
        continue;
      }
      if (!st.isFile() || st.size > 400_000 || NOT_ENTRY.test(e)) continue;
      const ext = extname(e).toLowerCase();
      const text = read(abs);
      const shebang = /^#!.*\b(python3?|bash|sh|zsh|node)\b/.exec(text)?.[1];
      let interpreter: string | undefined;
      let safe = false;
      const signals: string[] = [];
      if (ext === ".py") {
        interpreter = "python3";
        const parser = /\b(argparse|click|typer|docopt|optparse)\b|fire\.Fire/.exec(text)?.[1] ?? (/fire\.Fire/.test(text) ? "fire" : undefined);
        safe = Boolean(parser) && /__name__\s*==\s*["']__main__["']|^@(click|app)\.|typer\.run|fire\.Fire/m.test(text);
        if (parser) signals.push(`parses arguments with ${parser}`);
      } else if (ext === ".sh" || ext === ".bash" || (!ext && shebang && /^(ba)?sh|zsh$/.test(shebang))) {
        interpreter = shebang === "zsh" ? "zsh" : "bash";
        safe = /(^|\s)(-h\|--help|--help\)|-h\)|getopts\b)|\busage\s*\(\)|\bshow_help\b|\bprint_usage\b/i.test(text);
        if (safe) signals.push("handles -h/--help itself");
      } else if ([".js", ".mjs", ".cjs"].includes(ext) || (!ext && shebang === "node")) {
        interpreter = "node";
        const parser = /\b(commander|yargs|minimist|cac|meow|citty|clipanion|parseArgs)\b/.exec(text)?.[1];
        safe = Boolean(parser) || /["']--help["']/.test(text);
        if (safe) signals.push(parser ? `parses arguments with ${parser}` : "handles --help itself");
        if (!/process\.argv|parseArgs|commander|yargs/.test(text)) safe = false;
      }
      if (!interpreter) continue;
      // It must be something to run, not a module.
      if (!(shebang || /__name__\s*==\s*["']__main__["']|process\.argv|\bsys\.argv\b|^\s*(?:\w+\s*=\s*)?(?:raw_)?input\s*\(|\$\{?1\b|"\$@"|^(?:\w+\s*=\s*)?[\w.]+\.parse(?:_known)?_args\(|^\w+\.parse\(|^\w+\(\)\s*$|^(?:typer|fire)\.\w+\(/m.test(text))) continue;
      const rel = relative(root, abs);
      const stem = basename(e, ext).replace(/[^A-Za-z0-9._-]+/g, "_");
      if (!SAFE_BIN.test(stem)) continue;
      let spec = staticOptions(abs, text);
      const meant = Boolean(shebang) || (st.mode & 0o111) !== 0;
      const lang = langOf(ext, text);
      // Arguments read by hand: the script's own usage string shows their shape.
      if (!spec && !safe) {
        spec = handRolledSpec(text, [e, stem]);
        if (spec) signals.push("positionals read from its own usage string");
      }
      if (spec) signals.unshift(`options read from its source (${spec.flags.length} options${spec.subs.length ? `, ${spec.subs.length} commands` : ""})`);
      else if (!safe) {
        unsafe.push(rel);
        const why = promptCause(text, lang);
        if (why) {
          interactive.push({ root, file: abs, rel, interpreter, bin: stem, signals: [], stem, interactive: why });
          continue;
        }
        const argv = readsArgv(text, lang);
        if (meant || argv) bare.push({ root, file: abs, rel, interpreter, bin: stem, signals: ["a runnable script without an option parser"], stem, bare: true, meant, handRolled: argv, usage: usageLine(text, [e, stem])?.line });
        continue;
      }
      found.push({ root, file: abs, rel, interpreter, bin: stem, signals, stem, spec });
      if (found.length >= 40) return;
    }
  };
  walk(root, 0);
  // Two scripts of one name in different folders: the second is named after its folder.
  const seen = new Set<string>();
  for (const f of [...found, ...bare]) {
    if (seen.has(f.bin)) f.bin = `${basename(join(f.file, ".."))}_${f.stem}`.replace(/[^A-Za-z0-9._-]+/g, "_");
    seen.add(f.bin);
  }
  return { found, unsafe, bare: bare.slice(0, 20), interactive };
}

/** An executable stand-in outside the repo that starts the script with its interpreter, so it can be crawled like any command. */
export function scriptShim(s: ScriptFile): string {
  const dir = join(process.env.REPOMCP_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "repomcp"), "shims", createHash("sha256").update(s.file).digest("hex").slice(0, 12));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shim = join(dir, s.bin);
  const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
  writeFileSync(shim, `#!/bin/sh\nexec ${s.interpreter} ${q(s.file)} "$@"\n`, { mode: 0o700 });
  chmodSync(shim, 0o700);
  return shim;
}

/** Tools of a script read from its source: nothing runs now, the interpreter starts only when a tool is called. */
export function staticScriptSurface(sc: ScriptFile, label = `${sc.bin} (${sc.interpreter} script)`): Surface {
  const spec = sc.spec!;
  const nodes = toNodes({ ...spec, summary: spec.summary ?? firstLine(read(sc.file)) ?? sc.stem.replace(/[_-]+/g, " ") });
  const names = commandNames(sc.rel, sc.bin);
  const d = discoveryFromNodes(sc.bin, () => scriptShim(sc), nodes, { examples: (path, parsed) => examplesFor(sc.root, names, path, parsed) });
  return {
    kind: "cli",
    source: sc.rel,
    label,
    confidence: d.tools.length ? "medium" : "low",
    executable: d.tools.length > 0,
    tools: d.tools,
    handlers: d.handlers,
    notes: [`${sc.rel}: options were read from its source; nothing was run. A tool starts \`${sc.interpreter} ${sc.rel}\` only when it is called. Tools that do not read as read-only need --allow-write.`],
  };
}

const firstLine = (t: string): string | undefined => {
  const doc = /^(?:#!.*\n)?(?:\s*#.*\n)*\s*(?:"""|\'\'\')\s*([\s\S]*?)(?:"""|\'\'\')/.exec(t)?.[1]?.trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, " ");
  if (doc) return doc.slice(0, 200);
  for (const l of t.split(/\r?\n/).slice(0, 25)) {
    const m = /^\s*(?:#|\/\/)\s*(?!!|-\*-|coding|vim:|shellcheck|eslint|copyright|license|SPDX)(\S.{8,})$/i.exec(l);
    if (m && !/^[=#*-]+$/.test(m[1])) return m[1].trim().slice(0, 200);
  }
  return undefined;
};

/** A runnable script with no option parser: one tool taking free arguments. It reads as read-only only when its name says so. */
export function bareScriptSurface(sc: ScriptFile): Surface {
  const name = `cli_${sc.bin.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
  const mutates = !taskIsReadOnly(sc.stem);
  const desc = firstLine(read(sc.file)) ?? sc.stem.replace(/[_-]+/g, " ");
  const ex = freeExamples(sc.root, commandNames(sc.rel, sc.bin));
  const tool: RepomcpTool = {
    name,
    description: `${`${desc} (arguments are passed as they are; its options could not be read${sc.usage ? `; its usage: ${sc.usage}` : ""})`.slice(0, 300)}${exampleSuffix(ex)}`,
    inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" }, description: "command-line arguments for the script" } }, ...(ex.length ? { examples: ex.map((e) => e.args) } : {}) },
    mutates,
    annotations: { readOnlyHint: !mutates, destructiveHint: mutates, idempotentHint: !mutates, openWorldHint: true },
  };
  const handler: ToolHandler = async (a) => {
    const args = Array.isArray(a.args) ? a.args.map(String) : [];
    if (args.some((x) => x.includes("\0"))) throw new Error("bad argument");
    const r = await runBinaryAsync(scriptShim(sc), args, 120_000);
    return [r.stdout.trim(), r.stderr.trim() && `[stderr] ${r.stderr.trim()}`, exitNote(r.code, 120_000)].filter(Boolean).join("\n") || "(no output)";
  };
  return { kind: "cli", source: sc.rel, label: `${sc.bin} (${sc.interpreter} script)`, confidence: "low", executable: true, tools: [tool], handlers: { [name]: handler }, notes: [] };
}

/** A repo of several small scripts and no package manifest: each script is its own set of tools. */
export async function scriptCollectionSurface(scripts: ScriptFile[], root: string, runtime: boolean): Promise<Surface> {
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  const notes: string[] = [];
  for (const sc of scripts) {
    let s: Surface | undefined;
    if (sc.bare) s = bareScriptSurface(sc);
    else if (sc.spec) s = staticScriptSurface(sc);
    else if (runtime) s = await cliSurface(scriptCli(sc, root), root, scriptShim(sc));
    if (!s) continue;
    for (const t of s.tools) {
      if (tools.some((x) => x.name === t.name)) continue;
      tools.push({ ...t, description: addNote(t.description, ` [${sc.rel}]`).slice(0, 560) });
      handlers[t.name] = s.handlers[t.name];
    }
  }
  notes.push(`${scripts.length} scripts, each served as its own tool${scripts.some((s) => s.spec) ? "; options were read from their sources, nothing was run" : ""}. A tool starts its script only when it is called. Tools that do not read as read-only need --allow-write.`);
  return { kind: "cli", source: "scripts", label: `${basename(root)} (${scripts.length} scripts)`, confidence: "medium", executable: tools.length > 0, tools, handlers, notes };
}

export const scriptCli = (s: ScriptFile, root: string): DeclaredCli => ({ bin: s.bin, ecosystem: "script", dir: root, manifest: s.file, install: [] });

// ---- task runners ----

export type TaskRunner = "make" | "just" | "npm";
export type Task = { name: string; doc?: string; params: string[] };
export type TaskFile = { runner: TaskRunner; file: string; rel: string; tasks: Task[] };

/** Chores every project has: they build or check the project, they are not what it is for. */
const CHORE = /^(build|builds|test|tests|lint|format|fmt|clean|distclean|install|uninstall|prepare|prepublish\w*|prepack|postinstall|preinstall|pre\w+|post\w+|dev|watch|typecheck|coverage|docs?|release|publish|all|default|help|ci|check|setup|bootstrap|deps|dist|package|run-tests?|test-\w+|lint-\w+)$/i;
const READ_ONLY = new Set(["status", "list", "ls", "show", "check", "info", "doctor", "version", "print", "get", "view", "cat", "stats", "stat", "ping", "health", "whoami", "log", "logs", "diff", "lint", "test", "tail", "find", "search", "describe", "report"]);

export function taskIsReadOnly(name: string): boolean {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => READ_ONLY.has(w));
}

function docAbove(lines: string[], i: number): string | undefined {
  const m = /^\s*#\s*(?!!)(.+)$/.exec(lines[i - 1] ?? "");
  return m?.[1].trim();
}

export function findTasks(root: string, hasDeclaredCli: boolean): TaskFile[] {
  const out: TaskFile[] = [];
  const keep = (tasks: Task[]) => tasks.filter((t) => !CHORE.test(t.name) && !t.name.startsWith("_") && !t.name.startsWith(".") && !/[%$/]/.test(t.name));
  for (const name of ["Makefile", "makefile", "GNUmakefile"]) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const lines = read(file).split(/\r?\n/);
    const tasks: Task[] = [];
    lines.forEach((l, i) => {
      const m = /^([A-Za-z][\w.-]*)\s*:(?![=:])\s*[^#\n]*(?:##\s*(.*))?$/.exec(l);
      if (m) tasks.push({ name: m[1], doc: m[2]?.trim() || docAbove(lines, i), params: [] });
    });
    // A Makefile that compiles a C project is a build file, not a tool box.
    if (/^\s*(CC|CXX|CFLAGS|OBJS)\s*[:+?]?=|\.o\s*:|\$\(CC\)/m.test(lines.join("\n"))) continue;
    const t = keep(tasks);
    if (t.length) out.push({ runner: "make", file, rel: name, tasks: t });
    break;
  }
  for (const name of ["justfile", "Justfile", ".justfile"]) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const lines = read(file).split(/\r?\n/);
    const tasks: Task[] = [];
    lines.forEach((l, i) => {
      const m = /^@?([A-Za-z][\w-]*)((?:\s+[*+]?\w+(?:\s*=\s*(?:"[^"]*"|'[^']*'|\S+))?)*)\s*:(?!=)/.exec(l);
      if (m) tasks.push({ name: m[1], doc: docAbove(lines, i), params: [...m[2].matchAll(/[*+]?(\w+)/g)].filter((x, j, a) => !/^["']/.test(x[0]) && a.findIndex((y) => y[1] === x[1]) === j).map((x) => x[1]).slice(0, 8) });
    });
    const t = keep(tasks);
    if (t.length) out.push({ runner: "just", file, rel: name, tasks: t });
    break;
  }
  if (!hasDeclaredCli) {
    try {
      const file = join(root, "package.json");
      const pkg = JSON.parse(read(file)) as { scripts?: Record<string, string> };
      const tasks = Object.entries(pkg.scripts ?? {}).map(([name, cmd]): Task => ({ name, doc: `npm run ${name}: ${cmd}`.slice(0, 160), params: [] }));
      // Scripts that are all npm lifecycle names (start, deploy, ...) run the project itself: a toolbox has at least one task of its own.
      const kept = keep(tasks);
      const t = kept.every((x) => /^(start|serve|deploy|secrets?|preview|storybook|migrate)$/i.test(x.name)) ? [] : kept;
      if (t.length) out.push({ runner: "npm", file, rel: "package.json", tasks: t });
    } catch {
      /* no package.json */
    }
  }
  return out;
}

const RUN: Record<TaskRunner, (name: string, args: string[]) => [string, string[]]> = {
  make: (n, a) => ["make", [n, ...a]],
  just: (n, a) => ["just", [n, ...a]],
  npm: (n, a) => ["npm", ["run", n, ...(a.length ? ["--", ...a] : [])]],
};

/** Each task is one tool that runs `make X` / `just X` / `npm run X` in the repo. Tasks that do not read as read-only need --allow-write. */
export function tasksSurface(tf: TaskFile, root: string): Surface {
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  for (const t of tf.tasks.slice(0, 40)) {
    const name = `${tf.runner}_${t.name.replace(/[^A-Za-z0-9]+/g, "_")}`.slice(0, 64);
    const mutates = !taskIsReadOnly(t.name);
    const params = t.params.length ? ` Parameters in order: ${t.params.join(", ")}.` : "";
    const ex = taskExamples(root, tf.runner, t.name);
    tools.push({
      name,
      description: `${`${t.doc ?? `Run ${tf.runner} ${t.name}`}${params}`.slice(0, 300)}${exampleSuffix(ex)}`,
      inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" }, description: tf.runner === "make" ? "extra make arguments, e.g. VAR=value" : "arguments for the task" } }, ...(ex.length ? { examples: ex.map((e) => e.args) } : {}) },
      mutates,
      annotations: { readOnlyHint: !mutates, destructiveHint: mutates, idempotentHint: !mutates, openWorldHint: true },
    });
    handlers[name] = async (a) => {
      const args = Array.isArray(a.args) ? a.args.map(String) : [];
      if (args.some((x) => x.includes("\0"))) throw new Error("bad argument");
      const [cmd, argv] = RUN[tf.runner](t.name, args);
      const r = await runBinaryAsync(cmd, argv, 120_000, root);
      return [r.stdout.trim(), r.stderr.trim() && `[stderr] ${r.stderr.trim()}`, exitNote(r.code, 120_000)].filter(Boolean).join("\n") || "(no output)";
    };
  }
  return {
    kind: "cli",
    source: tf.rel,
    label: `${tf.runner} tasks (${basename(root)})`,
    confidence: "medium",
    executable: true,
    tools,
    handlers,
    notes: [`Each tool runs \`${tf.runner} <task>\` in the repo (${tf.rel}). Tasks that do not look read-only need --allow-write.`],
  };
}

export const readmeMentions = (root: string, word: string) => readmeText(root).includes(word);
