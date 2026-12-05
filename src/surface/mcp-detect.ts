import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

/**
 * Finding a repo's own MCP server from what package authors leave behind: dependencies on an MCP SDK,
 * the package name, keywords and description, a registry server.json, and above all the README's
 * install snippet (`{"command": "npx", "args": ["-y", "pkg"]}`), which is how every MCP server says how to start it.
 */
export type McpPackage = {
  /** Name it is published under (npm or PyPI). */
  name: string;
  ecosystem: "node" | "python";
  runner: "npx" | "uvx";
  /** Command word to run besides the package: a bin whose name differs from the package. */
  bin?: string;
  dir: string;
  manifest: string;
  /** True when a bin / console script is declared, so the manifest alone says how to run it. */
  hasBin: boolean;
  /** True when the README shows how to launch this very package. */
  snippet: boolean;
  /** Environment variables the README snippet sets, with placeholder values: many servers refuse to start without them. */
  env: Record<string, string>;
  score: number;
  signals: string[];
  /** Published package (not private): it can be started without building this checkout. */
  published: boolean;
};

/** Package names that say "MCP server": mcp-foo, foo-mcp, foo-mcp-server, @scope/mcp, mcp_server_x. */
export const MCP_NAME = /(^|[-_./@])mcp([-_./]|$)|mcpserver|mcp-server|model-?context-?protocol/i;
const SDK = /@modelcontextprotocol\/sdk|["'\s]fastmcp\b|["'\s]mcp(?:\[[^\]]*\])?\s*(?:[>=<~!;"',]|$)|mcp-framework|@mcp\/|\brmcp\b|mark3labs\/mcp-go|modelcontextprotocol\/go-sdk/m;
/** An MCP SDK that is the thing itself (client, framework, SDK repos), not a server built with it. */
const SDK_SELF = /^(@modelcontextprotocol\/(?!server-)|mcp$|fastmcp$|mcp-framework$|mcp-use$|mcp-agent$)/i;

const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "target", "vendor", "__pycache__", "tests", "test", "examples", "example", "fixtures", "testdata", "docs", "e2e", "sample", "samples", "demo", "demos"]);

function manifestFiles(root: string, depth = 3): string[] {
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
      try {
        if (e === "package.json" || e === "pyproject.toml") {
          if (lstatSync(abs).isFile()) out.push(abs);
        } else if (d > 0 && lstatSync(abs).isDirectory()) walk(abs, d - 1);
      } catch {
        /* skip */
      }
    }
  };
  walk(root, depth);
  return out;
}

const read = (f: string) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return "";
  }
};

type Launch = { runner: string; pkg: string; env: Record<string, string> };

/** "@scope/name@1.2.3" -> "@scope/name"; "name==1.0" -> "name"; "name[extra]" -> "name". */
function bare(pkg: string): string {
  return pkg.replace(/^(@[^/@]+\/[^@=<>~!\[]+|[^@=<>~!\[]+).*$/, "$1");
}

/** Every `command + args (+ env)` launch a README shows, in JSON config blocks and `mcp add ... -- npx -y pkg` lines. */
export function readmeLaunches(text: string): Launch[] {
  const out: Launch[] = [];
  const add = (runner: string, argv: string[], env: Record<string, string>, strict = false) => {
    const words = argv.filter((a) => a !== "run" && a !== "dlx" && a !== "exec");
    const from = words.findIndex((a) => a === "--from");
    const pkg = from >= 0 ? words[from + 1] : words.find((a) => !a.startsWith("-"));
    // `npx pkg dev` is a CLI with a subcommand; a server start line has the package and at most flags.
    const rest = words.slice(words.indexOf(pkg ?? "") + 1);
    if (strict && rest.some((w, i) => !w.startsWith("-") && !(i > 0 && rest[i - 1].startsWith("-")))) return;
    if (pkg && /^[@\w][\w@./=<>~!\[\],-]*$/.test(pkg)) out.push({ runner, pkg: bare(pkg), env });
  };
  const envAfter = (at: number) => {
    const m = /"env"\s*:\s*\{([^}]*)\}/.exec(text.slice(at, at + 700));
    return Object.fromEntries([...(m?.[1] ?? "").matchAll(/"([A-Z][A-Z0-9_]+)"\s*:/g)].map((x) => [x[1], "placeholder"]));
  };
  // `npx x` is how any CLI is run: only a launch that sits next to the word MCP (a config block, a heading, a sentence) counts.
  const nearMcp = (at: number) => /mcp|model context protocol/i.test(text.slice(Math.max(0, at - 400), at + 200));
  for (const m of text.matchAll(/"command"\s*:\s*"(npx|uvx|bunx|pnpx|pipx)"\s*,\s*"args"\s*:\s*\[([^\]]*)\]/g)) {
    if (nearMcp(m.index!)) add(m[1], [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1]), envAfter(m.index! + m[0].length));
  }
  for (const m of text.matchAll(/\bmcp\s+add\b[^\n]*?\s--\s+(npx|uvx|bunx|pnpx)\s+([^\n`]+)/g)) add(m[1], m[2].trim().split(/\s+/), {}, true);
  for (const m of text.matchAll(/^\s*(?:\$\s*)?(npx|uvx|bunx|pnpx)\s+([^\n`]+)$/gm)) if (nearMcp(m.index!)) add(m[1], m[2].trim().split(/\s+/), {}, true);
  return out;
}

/** Packages in the repo that are MCP servers, best evidence first. A package without a bin and without a README launch is a library, not a server. */
export function findMcpPackages(root: string): McpPackage[] {
  const readme = ["README.md", "readme.md", "README.rst", "README"].map((f) => read(join(root, f))).find(Boolean) ?? "";
  const launches = readmeLaunches(readme);
  const registry = (() => {
    try {
      const j = JSON.parse(read(join(root, "server.json"))) as { packages?: { identifier?: string; registryType?: string; registry_type?: string; registry_name?: string }[] };
      return (j.packages ?? []).map((p) => ({ id: p.identifier ?? "", type: (p.registryType ?? p.registry_type ?? p.registry_name ?? "").toLowerCase() }));
    } catch {
      return [];
    }
  })();
  const out: McpPackage[] = [];
  for (const file of manifestFiles(root)) {
    const dir = dirname(file);
    const text = read(file);
    const isNode = basename(file) === "package.json";
    let name = "";
    let description = "";
    let keywords: string[] = [];
    let bins: string[] = [];
    let isPrivate = false;
    let version = "";
    let depText = text;
    if (isNode) {
      try {
        const p = JSON.parse(text) as { name?: string; description?: string; keywords?: string[]; bin?: string | Record<string, string>; private?: boolean; version?: string };
        const q = p as { dependencies?: object; devDependencies?: object; peerDependencies?: object };
        depText = Object.keys({ ...q.dependencies, ...q.devDependencies, ...q.peerDependencies }).map((k) => `"${k}"`).join(" ");
        name = p.name ?? "";
        description = p.description ?? "";
        keywords = p.keywords ?? [];
        bins = typeof p.bin === "string" ? [name] : Object.keys(p.bin ?? {});
        isPrivate = Boolean(p.private);
        version = p.version ?? "";
      } catch {
        continue;
      }
    } else {
      name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(text.split(/^\[(?!project\]|tool\.poetry\])/m)[0] ?? "")?.[1] ?? "";
      description = /^\s*description\s*=\s*["']([^"']*)["']/m.exec(text)?.[1] ?? "";
      keywords = [...(/^\s*keywords\s*=\s*\[([^\]]*)\]/m.exec(text)?.[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
      const sec = /^\[(?:project|tool\.poetry)\.scripts\]\s*\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(text)?.[1] ?? "";
      bins = [...sec.matchAll(/^\s*([\w.-]+)\s*=/gm)].map((m) => m[1]);
      version = /^\s*version\s*=/m.test(text) ? "x" : "";
    }
    if (!name || SDK_SELF.test(name)) continue;
    const signals: string[] = [];
    let score = 0;
    const own = launches.find((l) => l.pkg.toLowerCase() === name.toLowerCase());
    const reg = registry.find((r) => r.id.toLowerCase() === name.toLowerCase());
    if (own) { score += 40; signals.push(`README shows how to start it as an MCP server (${own.runner} ${own.pkg})`); }
    if (reg || (dir === root && existsSync(join(root, "server.json")))) { score += 20; signals.push("has a registry server.json"); }
    if (SDK.test(depText)) { score += 15; signals.push("depends on an MCP SDK"); }
    if (MCP_NAME.test(name)) { score += 15; signals.push("named for MCP"); }
    if (keywords.some((k) => /^(mcp|model-?context-?protocol|mcp-server)$/i.test(k)) || /\bMCP\b|model context protocol/i.test(description)) { score += 10; signals.push("manifest describes an MCP server"); }
    if (bins.some((b) => MCP_NAME.test(b))) { score += 5; signals.push("bin named for MCP"); }
    const hasBin = bins.length > 0;
    if (score < 40 || (!hasBin && !own)) continue;
    const bin = hasBin && !bins.includes(name) ? bins.find((b) => MCP_NAME.test(b)) ?? bins[0] : undefined;
    out.push({
      name,
      ecosystem: isNode ? "node" : "python",
      runner: isNode ? "npx" : "uvx",
      bin: isNode ? undefined : bin ?? undefined,
      dir,
      manifest: file,
      hasBin,
      snippet: Boolean(own),
      env: own?.env ?? {},
      score,
      signals,
      published: !isPrivate && Boolean(version),
    });
  }
  return out.sort((a, b) => b.score - a.score || a.dir.length - b.dir.length);
}

/** How a client starts the published package: `npx -y name` / `uvx name`. */
export function launchOf(p: McpPackage): { cmd: string; args: string[] } {
  if (p.runner === "npx") return { cmd: "npx", args: ["-y", p.name] };
  return { cmd: "uvx", args: p.bin && p.bin !== p.name ? ["--from", p.name, p.bin] : [p.name] };
}

const short = (name: string) => {
  const base = basename(name).replace(/[^\w.-]+/g, "-");
  const scope = /^@([^/]+)\//.exec(name)?.[1];
  return scope && /^(mcp|server|mcp-server)$/i.test(base) ? `${scope}-${base}` : base;
};

/** The line to paste into a client's config for this package. */
export const clientSnippet = (p: McpPackage): string => {
  const l = launchOf(p);
  const env = Object.keys(p.env).length ? `, "env": {${Object.keys(p.env).map((k) => `"${k}": "<your value>"`).join(", ")}}` : "";
  return `{"mcpServers": {"${short(p.name)}": {"command": "${l.cmd}", "args": ${JSON.stringify(l.args)}${env}}}}`;
};

/** The same for Claude Code. */
export const claudeAddLine = (p: McpPackage): string => {
  const l = launchOf(p);
  return `claude mcp add ${short(p.name)} ${Object.keys(p.env).map((k) => `-e ${k}=<your value> `).join("")}-- ${l.cmd} ${l.args.join(" ")}`;
};

export type ForeignMcp = { how: string; add: string };

/** MCP servers a README sends you to (an mcpServers snippet, a remote /mcp URL): evidence that the product already has one, found without cloning anything else. */
export function readmePointers(root: string, own: McpPackage[]): ForeignMcp[] {
  const readme = ["README.md", "readme.md", "README.rst", "README"].map((f) => read(join(root, f))).find(Boolean) ?? "";
  const out: ForeignMcp[] = [];
  for (const l of readmeLaunches(readme)) {
    if (own.some((p) => p.name.toLowerCase() === l.pkg.toLowerCase())) continue;
    const args = l.runner === "uvx" || l.runner === "pipx" ? [l.pkg] : ["-y", l.pkg];
    out.push({ how: `${l.runner} ${args.join(" ")}`, add: `{"mcpServers": {"${short(l.pkg)}": {"command": "${l.runner}", "args": ${JSON.stringify(args)}}}}` });
  }
  for (const m of readme.matchAll(/"(?:url|serverUrl)"\s*:\s*"(https?:\/\/[^"\s]*mcp[^"\s]*)"/gi)) {
    const url = m[1].replace(/([?&](?:token|key|api[_-]?key)=)[^&]*/gi, "$1<your value>");
    out.push({ how: `remote MCP server ${url}`, add: `{"mcpServers": {"remote": {"url": "${url}"}}}` });
  }
  return out.filter((x, i) => out.findIndex((y) => y.how === x.how) === i).slice(0, 3);
}

export const relDir = (root: string, p: McpPackage): string => relative(root, p.dir);
