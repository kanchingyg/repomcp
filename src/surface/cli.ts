import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { crawlCliBinary } from "../adapters/cli-crawler.js";
import type { Surface } from "./types.js";

export type DeclaredCli = {
  /** Command name users type. */
  bin: string;
  ecosystem: "python" | "node" | "rust" | "go";
  /** Package directory that declares it. */
  dir: string;
  manifest: string;
  /** How to put it on PATH. */
  install: string[];
};

const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "target", "vendor", ".wrangler", "__pycache__", "tests", "test", "examples", "fixtures"]);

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
      if (["pyproject.toml", "package.json", "Cargo.toml", "go.mod"].includes(e)) out.push(abs);
      else if (d > 0) {
        try {
          if (statSync(abs).isDirectory()) walk(abs, d - 1);
        } catch {
          /* skip */
        }
      }
    }
  };
  walk(root, depth);
  return out;
}

/** Entries of a TOML table like [project.scripts] or an inline `scripts = { a = "b" }`. */
export function tomlTableKeys(text: string, table: string): string[] {
  const keys: string[] = [];
  const header = new RegExp(`^\\[${table.replace(/\./g, "\\.")}\\]\\s*$`, "m");
  const hm = header.exec(text);
  if (hm) {
    for (const line of text.slice(hm.index + hm[0].length).split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const km = /^\s*["']?([\w.-]+)["']?\s*=/.exec(line);
      if (km) keys.push(km[1]);
    }
  }
  const [parent, child] = [table.slice(0, table.lastIndexOf(".")), table.slice(table.lastIndexOf(".") + 1)];
  const ph = new RegExp(`^\\[${parent.replace(/\./g, "\\.")}\\]\\s*$`, "m").exec(text);
  if (ph) {
    const section = text.slice(ph.index + ph[0].length).split(/^\s*\[/m)[0];
    const inline = new RegExp(`^\\s*${child}\\s*=\\s*\\{([^}]*)\\}`, "m").exec(section);
    if (inline) for (const m of inline[1].matchAll(/["']?([\w.-]+)["']?\s*=/g)) keys.push(m[1]);
  }
  return [...new Set(keys)];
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
    if (name === "pyproject.toml") {
      const bins = [...tomlTableKeys(text, "project.scripts"), ...tomlTableKeys(text, "tool.poetry.scripts")];
      for (const bin of bins) out.push({ bin, ecosystem: "python", dir, manifest: file, install: ["uv", "tool", "install", rel] });
    } else if (name === "package.json") {
      try {
        const pkg = JSON.parse(text) as { name?: string; bin?: string | Record<string, string>; private?: boolean };
        const bins = typeof pkg.bin === "string" ? [basename(pkg.name ?? "cli")] : Object.keys(pkg.bin ?? {});
        for (const bin of bins) out.push({ bin, ecosystem: "node", dir, manifest: file, install: ["npm", "install", "-g", rel] });
      } catch {
        /* bad json */
      }
    } else if (name === "Cargo.toml") {
      const bins = [...text.matchAll(/\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
      const pkgName = /\[package\][^[]*?name\s*=\s*"([^"]+)"/.exec(text)?.[1];
      if (!bins.length && pkgName && existsSync(join(dir, "src", "main.rs"))) bins.push(pkgName);
      for (const bin of bins) out.push({ bin, ecosystem: "rust", dir, manifest: file, install: ["cargo", "install", "--path", rel] });
    } else if (name === "go.mod") {
      const mod = /^module\s+(\S+)/m.exec(text)?.[1];
      const cmdDir = join(dir, "cmd");
      const cmds = existsSync(cmdDir) ? readdirSync(cmdDir).filter((c) => existsSync(join(cmdDir, c, "main.go"))) : [];
      if (!cmds.length && mod && existsSync(join(dir, "main.go"))) cmds.push(basename(mod));
      for (const bin of cmds) out.push({ bin, ecosystem: "go", dir, manifest: file, install: ["go", "install", `./${relative(root, existsSync(join(cmdDir, bin)) ? join(cmdDir, bin) : dir) || "."}`] });
    }
  }
  return out;
}

export function onPath(bin: string): boolean {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [bin], { encoding: "utf8", shell: false });
  return r.status === 0 && r.stdout.trim().length > 0;
}

/** Install a declared CLI so it can be crawled. Only runs when the caller asks (--install). */
export function installCli(cli: DeclaredCli, root: string): { ok: boolean; output: string } {
  const [cmd, ...args] = cli.install;
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", shell: false, timeout: 300_000 });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-2000) };
}

export async function cliSurface(cli: DeclaredCli, root: string): Promise<Surface> {
  const source = relative(root, cli.manifest);
  if (!onPath(cli.bin)) {
    return {
      kind: "cli",
      source,
      label: `${cli.bin} (${cli.ecosystem} CLI)`,
      confidence: "medium",
      executable: false,
      tools: [],
      handlers: {},
      notes: [`"${cli.bin}" is declared but not installed. Run with --install, or: ${cli.install.join(" ")}`],
    };
  }
  const d = await crawlCliBinary(cli.bin, { depth: 2 });
  return {
    kind: "cli",
    source,
    label: `${cli.bin} (${cli.ecosystem} CLI)`,
    confidence: d.tools.length ? "high" : "low",
    executable: d.tools.length > 0,
    tools: d.tools,
    handlers: d.handlers,
    notes: d.tools.length ? [] : [`"${cli.bin} --help" produced nothing parseable.`],
  };
}
