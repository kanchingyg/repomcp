import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { childEnv, crawlCliBinary, installEnv, runBinaryAsync, stripAnsi } from "../adapters/cli-crawler.js";
import type { Surface } from "./types.js";
import { commandNames, examplesFor } from "./examples.js";

export type DeclaredCli = {
  /** Command name users type. */
  bin: string;
  ecosystem: "python" | "node" | "rust" | "go" | "c" | "script";
  /** Package directory that declares it. */
  dir: string;
  manifest: string;
  /** How to put it on PATH. */
  install: string[];
  /** Run first, in the package dir: build the bin the manifest points at when the repo ships sources only. */
  prepare?: string[][];
  /** What to tell the operator when the binary is missing and --install was not given. */
  hint?: string;
};

const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "target", "vendor", ".wrangler", "__pycache__", "tests", "test", "examples", "example", "fixtures", "fuzz", "testing", "testdata", "benches", "bench", "benchmarks", "docs", "scripts", "e2e"]);

function manifests(root: string, depth = 3): string[] {
  const out: string[] = [];
  const walk = (dir: string, d: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e) || e.startsWith(".")) continue;
      const abs = join(dir, e);
      if (["pyproject.toml", "setup.cfg", "setup.py", "package.json", "Cargo.toml", "go.mod", "Makefile.am", "CMakeLists.txt", "meson.build"].includes(e)) {
        if (lstatSync(abs).isFile()) out.push(abs);
      }
      else if (d > 0) {
        try {
          if (lstatSync(abs).isDirectory()) walk(abs, d - 1);
        } catch {
          /* skip */
        }
      }
    }
  };
  walk(root, depth);
  return out;
}

/** Entries of a TOML table, however it is spelled: a `[project.scripts]` header, an inline `scripts = { a = "b" }`, or dotted keys (`scripts.a = "b"`) in the parent table or at the top of the file. */
export function tomlTableKeys(text: string, table: string): string[] {
  const keys: string[] = [];
  const segs = table.split(".");
  const unq = (k: string) => k.replace(/^["']|["']$/g, "");
  const sections: { path: string; body: string }[] = [{ path: "", body: "" }];
  let cur = sections[0];
  for (const line of text.split(/\r?\n/)) {
    const hm = /^\s*\[(?!\[)\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (hm) sections.push((cur = { path: hm[1].replace(/["'\s]/g, ""), body: "" }));
    else if (/^\s*\[\[/.test(line)) sections.push((cur = { path: "[[]]", body: "" }));
    else cur.body += `${line}\n`;
  }
  const key = `("[^"]+"|'[^']+'|[\\w.-]+)`;
  for (const sec of sections.filter((x) => x.path === table)) for (const m of sec.body.matchAll(new RegExp(`^\\s*${key}\\s*=`, "gm"))) keys.push(unq(m[1]));
  // The table written from a parent: `scripts.a = ...` or `scripts = { a = ... }` under [project], or `project.scripts.a = ...` at the top.
  for (let k = 0; k < segs.length; k++) {
    const parent = segs.slice(0, k).join(".");
    const rest = segs.slice(k).map((r) => r.replace(/\./g, "\\.")).join("\\s*\\.\\s*");
    for (const sec of sections.filter((x) => x.path === parent)) {
      for (const m of sec.body.matchAll(new RegExp(`^\\s*${rest}\\s*\\.\\s*${key}\\s*=`, "gm"))) keys.push(unq(m[1]));
      const inline = new RegExp(`^\\s*${rest}\\s*=\\s*\\{([^}]*)\\}`, "m").exec(sec.body);
      if (inline) for (const m of inline[1].matchAll(/["']?([\w.-]+)["']?\s*=/g)) keys.push(m[1]);
    }
  }
  return [...new Set(keys)];
}

/** Command names a setuptools project declares: `console_scripts` in setup.cfg or setup.py. Aliases that point at the same function count once. */
export function consoleScripts(text: string, cfg: boolean): string[] {
  let lines: string[] = [];
  if (cfg) {
    const m = /^\[options\.entry_points\][^[]*?^\s*console_scripts\s*=([^[]*)/ms.exec(text);
    lines = (m?.[1] ?? "").split(/\r?\n/);
  } else {
    const m = /console_scripts["']\s*:\s*\[([^\]]*)\]/s.exec(text);
    lines = [...(m?.[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    // entry_points given as an INI string: """[console_scripts]\nfoo = pkg:main"""
    const ini = /\[console_scripts\]([^[]*)/.exec(text);
    if (ini) lines.push(...ini[1].split(/\r?\n/));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lines) {
    const e = /^\s*([\w.-]+)\s*=\s*([\w.:]+)/.exec(l);
    if (e && !seen.has(e[2])) {
      seen.add(e[2]);
      out.push(e[1]);
    }
  }
  return out;
}

/** `go install` names the binary after the module path, minus a trailing major-version element (`github.com/x/yq/v4` gives `yq`). */
export function goBinName(mod: string): string {
  const parts = mod.split("/");
  return /^v\d+$/.test(parts[parts.length - 1]) && parts.length > 1 ? parts[parts.length - 2] : parts[parts.length - 1];
}

/** A Go main package: any non-test .go file declaring `package main` (the entry is often named after the command, not main.go). A web server built on gin/echo/fiber/chi is an API, not a CLI. */
function isGoMain(dir: string): boolean {
  try {
    const mains = readdirSync(dir)
      .filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
      .map((f) => readFileSync(join(dir, f), "utf8").slice(0, 4096))
      .filter((head) => /^package main\b/m.test(head));
    const web = mains.some((h) => /gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux/.test(h));
    return mains.length > 0 && !(web && !mains.some((h) => /spf13\/cobra|urfave\/cli|alecthomas\/kong/.test(h)));
  } catch {
    return false;
  }
}

const nameList = (raw: string) => raw.replace(/\\\r?\n/g, " ").split(/\s+/).map((n) => n.replace(/\$\(EXEEXT\)$/, "")).filter((n) => n && !/[$@()]/.test(n));

/** Programs a native build installs: automake `bin_PROGRAMS`, CMake `add_executable` that `install(TARGETS ...)` ships, meson `executable(..., install: true)`. */
export function nativeBins(file: string, text: string): string[] {
  const base = basename(file);
  if (base === "Makefile.am") return [...text.matchAll(/^bin_PROGRAMS\s*\+?=((?:[^\n\\]|\\\r?\n)*)/gm)].flatMap((m) => nameList(m[1]));
  if (base === "meson.build") return [...text.matchAll(/\bexecutable\(\s*['"]([\w.-]+)['"][^)]*\binstall\s*:\s*true/gs)].map((m) => m[1]);
  const project = /\bproject\(\s*([\w.-]+)/i.exec(text)?.[1];
  const sub = (n: string) => n.replace(/\$\{(?:CMAKE_)?PROJECT_NAME\}/g, project ?? "$");
  const exes = [...text.matchAll(/\badd_executable\(\s*([^\s)]+)(?![^)]*\bIMPORTED\b)/gi)].map((m) => sub(m[1])).filter((n) => !/[$@]/.test(n));
  const KEYWORD = /^(RUNTIME|LIBRARY|ARCHIVE|OBJECTS|FRAMEWORK|BUNDLE|PUBLIC_HEADER|PRIVATE_HEADER|RESOURCE|DESTINATION|EXPORT|COMPONENT|PERMISSIONS|CONFIGURATIONS|INCLUDES|OPTIONAL)$/;
  const installed = new Set([...text.matchAll(/\binstall\(\s*TARGETS\s+([^)]*)\)/gi)].flatMap((m) => {
    const toks = m[1].split(/\s+/).filter(Boolean);
    const end = toks.findIndex((t) => KEYWORD.test(t));
    return (end < 0 ? toks : toks.slice(0, end)).map(sub);
  }));
  return exes.filter((n) => installed.has(n));
}

/** The nearest directory at or above `from` (not above `root`) that holds one of `names`: where the native build is driven from. */
function buildRoot(root: string, from: string, names: string[]): string | undefined {
  let best: string | undefined;
  for (let d = from; ; d = dirname(d)) {
    if (names.some((n) => existsSync(join(d, n)))) best = d;
    if (d === root || dirname(d) === d) break;
  }
  return best;
}

/** Vendored dependencies live in git submodules, which a shallow clone leaves empty. */
const submodules = (dir: string): string[][] => (existsSync(join(dir, ".gitmodules")) ? [["git", "submodule", "update", "--init", "--depth", "1", "--recursive"]] : []);

function nativeCli(root: string, file: string, bin: string): DeclaredCli | undefined {
  const prefix = join(homedir(), ".local");
  const jobs = String(Math.max(1, Math.min(8, Number(process.env.REPOMCP_BUILD_JOBS ?? 4))));
  const base = basename(file);
  const common = { bin, ecosystem: "c" as const, manifest: file };
  if (base === "Makefile.am") {
    const dir = buildRoot(root, dirname(file), ["configure.ac", "configure.in"]);
    if (!dir) return undefined;
    const prepare = [...submodules(dir), ...(existsSync(join(dir, "configure")) ? [] : [["autoreconf", "-fi"]]), ["./configure", `--prefix=${prefix}`], ["make", `-j${jobs}`]];
    return { ...common, dir, install: ["make", "install"], prepare, hint: `build and install it first: autoreconf -fi && ./configure --prefix=${prefix} && make && make install (or use --install)` };
  }
  const dir = buildRoot(root, dirname(file), [base]);
  if (!dir) return undefined;
  if (base === "meson.build") {
    const out = join(tmpdir(), `repomcp-build-${bin}`);
    return { ...common, dir, install: ["meson", "install", "-C", out], prepare: [...submodules(dir), ["meson", "setup", out, `--prefix=${prefix}`, "--buildtype=release"], ["meson", "compile", "-C", out]], hint: `build and install it first: meson setup build --prefix=${prefix} && meson install -C build (or use --install)` };
  }
  const out = join(tmpdir(), `repomcp-build-${bin}`);
  return { ...common, dir, install: ["cmake", "--install", out], prepare: [...submodules(dir), ["cmake", "-S", dir, "-B", out, "-DCMAKE_BUILD_TYPE=Release", `-DCMAKE_INSTALL_PREFIX=${prefix}`], ["cmake", "--build", out, `-j${jobs}`]], hint: `build and install it first: cmake -B build && cmake --build build && cmake --install build --prefix ${prefix} (or use --install)` };
}


/** Sibling packages of a JS workspace that `dir`'s package depends on and that are not built yet, leaves first: a build of the package fails without them. */
function workspaceBuilds(dir: string, pkg: { name?: string; dependencies?: Record<string, string> }, pm: string[]): string[][] {
  let rootDir = dirname(dir);
  let members: string[] = [];
  for (let i = 0; i < 4 && !members.length; i++, rootDir = dirname(rootDir)) {
    try {
      const ws = (JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as { workspaces?: string[] | { packages?: string[] } }).workspaces;
      const globs = Array.isArray(ws) ? ws : ws?.packages ?? [];
      for (const g of globs) {
        if (g.endsWith("/*")) {
          try {
            members.push(...readdirSync(join(rootDir, g.slice(0, -2))).map((n) => join(rootDir, g.slice(0, -2), n)));
          } catch {
            /* no such folder */
          }
        } else if (!g.includes("*")) members.push(join(rootDir, g));
      }
    } catch {
      /* no package.json here */
    }
  }
  const byName = new Map<string, { dir: string; pkg: { dependencies?: Record<string, string>; scripts?: Record<string, string>; main?: string } }>();
  for (const m of members) {
    try {
      const p = JSON.parse(readFileSync(join(m, "package.json"), "utf8")) as { name?: string; dependencies?: Record<string, string>; scripts?: Record<string, string>; main?: string };
      if (p.name) byName.set(p.name, { dir: m, pkg: p });
    } catch {
      /* not a package */
    }
  }
  const order: string[][] = [];
  const seen = new Set<string>([pkg.name ?? ""]);
  const visit = (deps: Record<string, string> | undefined) => {
    for (const d of Object.keys(deps ?? {})) {
      const sib = byName.get(d);
      if (!sib || seen.has(d)) continue;
      seen.add(d);
      visit(sib.pkg.dependencies);
      if (sib.pkg.scripts?.build && (!sib.pkg.main || !existsSync(join(sib.dir, sib.pkg.main)))) order.push(pm.includes("pnpm") ? [...pm, "--dir", sib.dir, "run", "build"] : ["npm", "run", "build", "--prefix", sib.dir]);
    }
  };
  visit(pkg.dependencies);
  return order;
}

export function findDeclaredClis(root: string): DeclaredCli[] {
  const out: DeclaredCli[] = [];
  for (const file of manifests(root)) {
    const dir = dirname(file);
    const rel = relative(root, dir) || ".";
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const name = basename(file);
    if (name === "Makefile.am" || name === "CMakeLists.txt" || name === "meson.build") {
      for (const bin of nativeBins(file, text)) {
        const c = nativeCli(root, file, bin);
        if (c) out.push(c);
      }
    } else if (name === "pyproject.toml" || name === "setup.cfg" || name === "setup.py") {
      const bins = name === "pyproject.toml" ? [...tomlTableKeys(text, "project.scripts"), ...tomlTableKeys(text, "tool.poetry.scripts")] : consoleScripts(text, name === "setup.cfg");
      for (const bin of bins) out.push({ bin, ecosystem: "python", dir, manifest: file, install: ["uv", "tool", "install", asRelPath(rel)] });
    } else if (name === "package.json") {
      try {
        const pkg = JSON.parse(text) as { name?: string; bin?: string | Record<string, string>; private?: boolean; scripts?: Record<string, string>; main?: string; dependencies?: Record<string, string> };
        const bins = typeof pkg.bin === "string" ? [basename(pkg.name ?? "cli")] : Object.keys(pkg.bin ?? {});
        const targets = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
        // A bin stub that imports `dist/` (main/module) is as unbuilt as a missing bin.
        const entries = [...targets, pkg.main, (pkg as { module?: string }).module].filter((t): t is string => typeof t === "string");
        const unbuilt = Boolean(pkg.scripts?.build) && entries.some((t) => !existsSync(join(dir, t)));
        // A pnpm workspace (catalog:/workspace: dependencies) cannot be installed by npm.
        const pm = existsSync(join(dirname(file), "pnpm-lock.yaml")) || existsSync(join(root, "pnpm-lock.yaml")) ? ["npx", "-y", "pnpm"] : ["npm"];
        // A package installed from a checkout has no node_modules until someone installs its dependencies; without them the bin dies on its first import.
        const needsDeps = Object.keys(pkg.dependencies ?? {}).length > 0 && !existsSync(join(dir, "node_modules")) && !existsSync(join(root, "node_modules"));
        // A package whose `main` output is not checked in and whose build is a Jake task (no `build` script) has the same problem.
        const jake = existsSync(join(dir, "jakefile.js")) ? readFileSync(join(dir, "jakefile.js"), "utf8") : "";
        const jakeTask = /\btask\(\s*['"]compile['"]/.test(jake) ? "compile" : /\btask\(\s*['"]build['"]/.test(jake) ? "build" : undefined;
        const jakeBuild = !unbuilt && jakeTask && typeof pkg.main === "string" && !existsSync(join(dir, pkg.main)) ? [[...pm, "install", "--ignore-scripts"], ["npx", "jake", jakeTask]] : undefined;
        const prepare = jakeBuild ?? (unbuilt ? [[...pm, "install", "--ignore-scripts"], ...workspaceBuilds(dir, pkg, pm), [...pm, "run", "build"]] : needsDeps ? [[...pm, "install", "--ignore-scripts", pm.includes("pnpm") ? "--prod" : "--omit=dev"]] : undefined);
        for (const bin of bins) out.push({ bin, ecosystem: "node", dir, manifest: file, install: ["npm", "install", "-g", "--ignore-scripts", asRelPath(rel)], prepare });
      } catch {
        /* bad json */
      }
    } else if (name === "Cargo.toml") {
      // Sections end at the next header line; a `[` inside a value (authors = ["x"]) must not end one.
      const sections = text.split(/^(?=\[)/m);
      const nameIn = (sec: string) => /^\s*name\s*=\s*"([^"]+)"/m.exec(sec)?.[1];
      const bins = sections.filter((x) => /^\[\[bin\]\]/.test(x)).map(nameIn).filter((n): n is string => Boolean(n));
      const pkgName = nameIn(sections.find((x) => /^\[package\]/.test(x)) ?? "");
      if (pkgName && existsSync(join(dir, "src", "main.rs")) && !bins.includes(pkgName)) bins.unshift(pkgName);
      // Auto-discovered binaries: src/bin/<name>.rs and src/bin/<name>/main.rs.
      try {
        for (const f of readdirSync(join(dir, "src", "bin"))) {
          const n = f.replace(/\.rs$/, "");
          if (!bins.includes(n) && (f.endsWith(".rs") || existsSync(join(dir, "src", "bin", f, "main.rs")))) bins.push(n);
        }
      } catch {
        /* no src/bin */
      }
      for (const bin of bins) out.push({ bin, ecosystem: "rust", dir, manifest: file, install: ["cargo", "install", "--path", rel] });
    } else if (name === "go.mod") {
      const mod = /^module\s+(\S+)/m.exec(text)?.[1];
      const cmdDir = join(dir, "cmd");
      const cmds = existsSync(cmdDir) ? readdirSync(cmdDir).filter((c) => isGoMain(join(cmdDir, c))) : [];
      if (!cmds.length && mod && isGoMain(dir)) cmds.push(goBinName(mod));
      for (const bin of cmds) out.push({ bin, ecosystem: "go", dir, manifest: file, install: ["go", "install", `./${relative(root, existsSync(join(cmdDir, bin)) ? join(cmdDir, bin) : dir) || "."}`] });
    }
  }
  // A Go or Rust CLI often has an npm wrapper of the same name: one command, the native one first.
  const uniq = out.filter((c, i) => SAFE_BIN.test(c.bin) && out.findIndex((o) => o.bin === c.bin) === i);
  const names = projectNames(root);
  const readme = readmeText(root);
  const score = new Map(uniq.map((c) => [c, mainScore(c, root, names, readme)]));
  return uniq.sort((a, b) => score.get(b)! - score.get(a)!);
}

/** Directories that hold a repo's own tooling, demos and release plumbing, not its product. */
export const HELPER_DIRS = new Set(["extra", "tools", "tool", "util", "utils", "contrib", "misc", "dev", "devtools", "hack", "support", "ci", "packaging", "release", "deploy", "docker", "playground", "demo", "demos", "sample", "samples", "website", "site", "resources", "assets", "internal", "build-tools", "maintainers", "debug", "dos", "windows"]);

const normName = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");

/** What the repo calls itself: its folder, and the names its root manifests declare. */
export function projectNames(root: string): Set<string> {
  const names = new Set<string>();
  const add = (n?: string) => {
    const v = normName((n ?? "").replace(/^@[^/]+\//, "").split("/").pop() ?? "");
    if (v) names.add(v);
  };
  add(basename(resolve(root)).replace(/^.*__/, "").replace(/@[0-9a-f]{6,}$/, ""));
  const read = (f: string) => {
    try {
      return readFileSync(join(root, f), "utf8");
    } catch {
      return "";
    }
  };
  try {
    add((JSON.parse(read("package.json") || "{}") as { name?: string }).name);
  } catch {
    /* bad json */
  }
  add(/^\s*name\s*=\s*["']([^"']+)["']/m.exec(read("pyproject.toml").split(/^\[(?!project\]|tool\.poetry\])/m)[0] ?? "")?.[1]);
  add(/^\[package\][^[]*?^\s*name\s*=\s*"([^"]+)"/ms.exec(read("Cargo.toml"))?.[1]);
  const mod = /^module\s+(\S+)/m.exec(read("go.mod"))?.[1];
  if (mod) add(goBinName(mod));
  const ac = /AC_INIT\(\s*\[?[^,\]]*\]?\s*,[^,]*,[^,]*,\s*\[?([\w.-]+)\]?/.exec(read("configure.ac"));
  add(ac?.[1]);
  add(/\bproject\(\s*([\w.-]+)/i.exec(read("CMakeLists.txt"))?.[1]);
  add(/\bproject\(\s*['"]([\w.-]+)/.exec(read("meson.build"))?.[1]);
  return names;
}

/** What the README shows in code (fenced blocks and inline spans): the commands it tells people to type. */
export function readmeText(root: string): string {
  for (const f of ["README.md", "README.rst", "README.txt", "README", "readme.md"]) {
    try {
      const text = readFileSync(join(root, f), "utf8").slice(0, 300_000);
      return [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g), ...text.matchAll(/`([^`\n]+)`/g), ...text.matchAll(/^(?: {4}|\t|::\s*\n\s+)(.+)$/gm)].map((m) => m[1]).join("\n");
    } catch {
      /* next */
    }
  }
  return "";
}

/** Which declared command is the product: its name is the project's, the README talks about it most, it sits near the root and outside helper folders. */
function mainScore(c: DeclaredCli, root: string, names: Set<string>, readme: string): number {
  const parts = relative(root, c.dir).split(/[\\/]/).filter(Boolean);
  const bin = normName(c.bin);
  let score = -parts.length * 5;
  if (names.has(bin)) score += 50;
  else if ([...names].some((n) => n.length > 2 && (n.startsWith(bin) || n.endsWith(bin) || bin.startsWith(n)) && bin.length > 1)) score += 15;
  if (parts.some((p) => HELPER_DIRS.has(p.toLowerCase()))) score -= 500;
  const esc = c.bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  score += Math.min(300, (readme.match(new RegExp(`(?<![\\w-./])${esc}(?![\\w-])`, "g")) ?? []).length * 3);
  return score;
}

/** A bin name is a bare command name. Anything with path characters could point at a file the repo ships. */
export const SAFE_BIN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `packages/cli` is a GitHub shorthand to npm; `./packages/cli` is a directory. */
function asRelPath(rel: string): string {
  return rel === "." ? "." : `./${rel}`;
}

function toolDirs(): string[] {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  return [process.env.GOBIN, process.env.GOPATH && join(process.env.GOPATH, "bin"), home && join(home, "go", "bin"), process.env.CARGO_HOME && join(process.env.CARGO_HOME, "bin"), home && join(home, ".cargo", "bin"), home && join(home, ".local", "bin"), dirname(process.execPath)].filter((d): d is string => Boolean(d));
}

export function isToolDirBinary(abs: string): boolean {
  return toolDirs().some((d) => abs.startsWith(d + sep));
}

/** Absolute path of `bin` on PATH, or undefined when it is missing or sits inside `root` (never run what the repo ships). */
export function trustedBinary(bin: string, root: string): string | undefined {
  if (!SAFE_BIN.test(bin)) return undefined;
  const base = resolve(root);
  // Where go/cargo/uv put what they install; often missing from a non-login PATH.
  const dirs = toolDirs();
  // Tool dirs first: what `--install` put there is the repo's own build, while a same-named command elsewhere on PATH may be another project.
  for (const dir of [...dirs, ...(process.env.PATH ?? "").split(delimiter)]) {
    if (!dir || !isAbsolute(dir)) continue;
    const abs = join(dir, bin);
    try {
      accessSync(abs, constants.X_OK);
      // A link in a PATH dir back into the repo (`npm install -g ./dir`) is the operator's own install; only a bin that sits inside the repo is refused.
      if (!lstatSync(abs).isDirectory() && !(abs + sep).startsWith(base + sep)) return abs;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

const INSTALL_TIMEOUT_MS = () => Number(process.env.REPOMCP_INSTALL_TIMEOUT_MS) || 600_000;

/** Install a declared CLI so it can be crawled. Only runs when the caller asks (--install). This executes the repo's own build code. */
export function installCli(cli: DeclaredCli, root: string): { ok: boolean; output: string } {
  let output = "";
  const steps: [string[], string][] = [...(cli.prepare ?? []).map((c): [string[], string] => [c, cli.dir]), [cli.install, cli.ecosystem === "c" ? cli.dir : root]];
  for (const [[cmd, ...args0], dir] of steps) {
    // npx run inside a package dir obeys that package's devEngines (a node or pnpm version this box lacks); run from a neutral dir and point pnpm at the package.
    const pnpm = cmd === "npx" && args0.includes("pnpm");
    const args = pnpm && !args0.includes("--dir") ? [...args0.slice(0, args0.indexOf("pnpm") + 1), "--dir", dir, ...args0.slice(args0.indexOf("pnpm") + 1)] : args0;
    const ms = INSTALL_TIMEOUT_MS();
    const r = spawnSync(cmd, args, { cwd: pnpm ? tmpdir() : dir, encoding: "utf8", shell: false, timeout: ms, killSignal: "SIGKILL", env: installEnv() });
    output = `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-5000);
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return { ok: false, output: `${output}\ntimed out after ${Math.round(ms / 1000)}s running ${[cmd, ...args].join(" ").slice(0, 120)}; the build keeps its progress, so rerun --install to continue (REPOMCP_INSTALL_TIMEOUT_MS raises the limit)` };
    if (r.error) return { ok: false, output: `${output}\n${(r.error as NodeJS.ErrnoException).code === "ENOENT" ? `${cmd} is not installed (needed to build this: ${[cmd, ...args].join(" ").slice(0, 120)})` : r.error.message}` };
    if (r.status !== 0) return { ok: false, output };
  }
  return { ok: true, output };
}

/** The reason an install failed, in one line: a missing tool or version, a timeout, or the last real error line; never npm's "see the log" pointer. */
export function installCause(output: string): string {
  const lines = output.split("\n").map((l) => l.replace(/^(?:(?:npm|pnpm)\s+)?(?:error|ERR!|ERR_PNPM_\w+)\b:?\s*/i, "").trim()).filter((l) => l && !/complete log of this run|^code \w+$|^$/i.test(l));
  const hard = [...lines].reverse().find((l) => /timed out after|is not installed \(needed/.test(l));
  const cause = hard ?? lines.find((l) => /(not found|requires|is required|missing|cannot find|could not find|no such|unknown option|install it|does not match|unsupported|incompatible|ENOENT|EBADDEVENGINES|EBADENGINE)/i.test(l));
  return (cause ?? [...lines].reverse().find((l) => /\b(error|failed)\b/i.test(l)) ?? lines[lines.length - 1] ?? "no output (the command exited without saying why)").slice(0, 300);
}

/** The one-line description a package manifest gives (package.json, pyproject.toml, Cargo.toml). */
export function manifestAbout(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8");
    const d = basename(file) === "package.json" ? (JSON.parse(text) as { description?: string }).description : /^description\s*=\s*["']([^"'\n]+)["']/m.exec(text)?.[1];
    return d?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function cliSurface(cli: DeclaredCli, root: string, binPath?: string): Promise<Surface> {
  const source = relative(root, cli.manifest);
  const label = `${cli.bin} (${cli.ecosystem} CLI)`;
  const bin = binPath ?? trustedBinary(cli.bin, root);
  if (!bin) {
    return {
      kind: "cli",
      source,
      label,
      confidence: "medium",
      executable: false,
      tools: [],
      handlers: {},
      notes: [`"${cli.bin}" is declared but not installed. ${cli.hint ?? `Run with --install (this executes the repo's build code), or install it yourself: ${cli.install.join(" ")}`}`],
    };
  }
  const names = commandNames(cli.bin, ...(cli.ecosystem === "script" ? [cli.manifest] : []));
  const d = await crawlCliBinary(bin, { depth: 2, trusted: true, about: manifestAbout(cli.manifest), examples: (path, parsed) => examplesFor(root, names, path, parsed) });
  // Commands that write are hidden without --allow-write. One read-only tool shows the usage text so the agent can still see what exists and tell the user what to allow.
  if (d.tools.some((t) => t.mutates)) {
    const name = `${cli.bin.replace(/[^A-Za-z0-9]+/g, "_")}_usage`;
    d.tools.push({
      name,
      description: `Show the usage text of ${cli.bin}, or of one subcommand (read-only)`,
      inputSchema: { type: "object", properties: { command: { type: "string", description: "subcommand path, e.g. 'remote add'; empty for the top level" } } },
      mutates: false,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
    d.handlers[name] = async (args) => {
      const path = String(args.command ?? "").trim().split(/\s+/).filter(Boolean);
      if (path.some((p) => !/^[A-Za-z0-9][\w.:-]*$/.test(p))) throw new Error("command must be plain subcommand words");
      const r = await runBinaryAsync(bin, [...path, "--help"], 15_000);
      return stripAnsi(`${r.stdout}${r.stderr}`).trim() || "(no output)";
    };
  }
  return {
    kind: "cli",
    source,
    label,
    confidence: d.tools.length ? "high" : "low",
    executable: d.tools.length > 0,
    tools: d.tools,
    handlers: d.handlers,
    notes: d.tools.length ? ["CLI tools run programs, so each one needs --allow-write unless it is a plain list/show/get/status/info/version command."] : [`"${cli.bin} --help" produced nothing parseable.`],
  };
}
