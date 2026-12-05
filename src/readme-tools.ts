import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "./exec.js";
import type { RepomcpTool } from "./types.js";
import type { AdapterDiscovery, ToolHandler } from "./adapters/types.js";

export type ReadmeCommand = {
  command: string;
  description: string;
  section: string;
  source: string;
  line: number;
  origin: "fence" | "inline";
};

const SHELL_LANGS = new Set(["", "bash", "sh", "shell", "console", "zsh", "terminal", "shellsession", "cmd", "powershell"]);

const COMMAND_WORDS = new Set([
  "npm", "npx", "bun", "bunx", "pnpm", "pnpx", "yarn", "node", "deno", "tsx", "ts-node", "vite", "vitest", "jest", "tsc", "eslint", "prettier",
  "python", "python3", "pip", "pip3", "uv", "uvx", "poetry", "pytest", "ruff", "mypy", "poe",
  "cargo", "rustup", "go", "make", "just", "task", "cmake", "mvn", "gradle", "./gradlew", "dotnet", "mix", "bundle", "rake", "rails", "composer", "php", "ruby", "gem",
  "docker", "docker-compose", "kubectl", "terraform", "helm", "wrangler", "supabase", "prisma", "drizzle-kit", "firebase", "vercel", "netlify", "flyctl",
  "git", "gh", "curl", "wget", "ls", "cat", "pwd", "echo", "sh", "bash", "claude", "repomcp",
]);

const READ_ONLY_TAIL = new Set(["--help", "-h", "--version", "-v", "-V", "version", "help"]);
const READ_ONLY_FIRST = new Set(["ls", "pwd", "cat", "echo", "which"]);
const GIT_READ_ONLY = new Set(["status", "log", "diff", "show", "branch", "remote", "describe", "rev-parse", "blame"]);

export type CommandInfo = {
  argv: string[] | null;
  /** Pipes, chaining, redirection, env prefixes or substitution: cannot be run without a shell. */
  shellSyntax: boolean;
  /** Contains <placeholder>, [optional], $VAR or ... that the reader must fill in. */
  placeholders: boolean;
  readOnly: boolean;
  dangerous: boolean;
  network: boolean;
};

/** Split a command line into argv. Returns null when it needs a shell. */
export function splitArgv(command: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else if (ch === "$" && quote === '"' && command[i + 1] === "(") return null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = "";
      started = false;
      continue;
    }
    if ("|&;<>`".includes(ch)) return null;
    if (ch === "$" && command[i + 1] === "(") return null;
    if (ch === "\\" && i + 1 < command.length) {
      cur += command[++i];
      started = true;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (quote) return null;
  if (started || cur) out.push(cur);
  return out;
}

/** Decide how safe a documented command is. Anything not provably read-only counts as exec. */
export function classifyCommand(command: string): CommandInfo {
  const argv = splitArgv(command);
  const first = argv?.[0] ?? command.trim().split(/\s+/)[0] ?? "";
  const shellSyntax = argv === null || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first);
  const placeholders = /<[^<>\s][^<>]*>|\[[^\]]+\]|\$\{?[A-Za-z_]|\.\.\.|\{\{/.test(command);
  let readOnly = false;
  if (argv && !shellSyntax && argv.length > 0) {
    const last = argv[argv.length - 1];
    if (argv.length >= 2 && READ_ONLY_TAIL.has(last)) readOnly = true;
    else if (READ_ONLY_FIRST.has(first)) readOnly = true;
    else if (first === "git" && GIT_READ_ONLY.has(argv[1] ?? "")) {
      readOnly = !(argv[1] === "branch" && argv.slice(2).some((a) => !a.startsWith("-") || a === "-d" || a === "-D"));
    }
  }
  if (/[|;&]\s*(ba)?sh\b/.test(command)) readOnly = false;
  const dangerous =
    /\b(rm|sudo|chmod|chown|dd|mkfs)\b/.test(command) ||
    /\b(deploy|publish|push|drop|truncate|destroy|wipe|purge)\b/i.test(command) ||
    /(--force|-rf\b|reset --hard)/.test(command) ||
    /\|\s*(ba)?sh\b/.test(command);
  const network = /\b(curl|wget|git (clone|pull|fetch|push)|npm (install|i|ci)|pip3? install|docker pull|bun (install|add)|pnpm (install|add)|yarn (install|add))\b/.test(
    command,
  );
  return { argv, shellSyntax, placeholders, readOnly, dangerous, network };
}

function looksLikeCommand(line: string, knownBins: Set<string>): boolean {
  const first = line.split(/\s+/)[0] ?? "";
  if (COMMAND_WORDS.has(first) || knownBins.has(first)) return true;
  return /^\.\.?\/[\w./-]+$/.test(first) && !first.endsWith("/");
}

/** Extract documented shell commands from markdown (fenced blocks and inline code). */
export function parseReadmeCommands(
  markdown: string,
  opts: { source?: string; knownBins?: string[] } = {},
): ReadmeCommand[] {
  const source = opts.source ?? "README.md";
  const knownBins = new Set(opts.knownBins ?? []);
  const lines = markdown.split(/\r?\n/);
  const out: ReadmeCommand[] = [];
  const seen = new Set<string>();
  let section = "";
  let fence: { marker: string; lang: string } | null = null;
  let pendingComment = "";
  let continuation: { text: string; line: number; comment: string } | null = null;

  const push = (command: string, line: number, origin: "fence" | "inline", comment: string) => {
    const cmd = command.trim().replace(/\s+/g, " ");
    if (!cmd || seen.has(cmd)) return;
    if (/^(cd|export|set|source|unset|alias)\b/.test(cmd) || cmd.includes("<<")) return;
    seen.add(cmd);
    out.push({
      command: cmd,
      description: comment || "",
      section,
      source,
      line,
      origin,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const fenceMatch = raw.match(/^\s*(```+|~~~+)\s*([\w-]*)/);
    if (fenceMatch) {
      if (!fence) {
        fence = { marker: fenceMatch[1], lang: fenceMatch[2].toLowerCase() };
        pendingComment = "";
        continuation = null;
      } else if (raw.trim().startsWith(fence.marker)) {
        fence = null;
        continuation = null;
      }
      continue;
    }
    if (fence) {
      if (!SHELL_LANGS.has(fence.lang)) continue;
      let text = raw.trim();
      if (!text) {
        pendingComment = "";
        continue;
      }
      if (text.startsWith("#") && !continuation) {
        pendingComment = text.replace(/^#+\s*/, "");
        continue;
      }
      const prompted = /^[$>]\s+/.test(text);
      text = text.replace(/^[$>]\s+/, "");
      if (continuation) {
        continuation.text += ` ${text.replace(/\\$/, "").trim()}`;
        if (!text.endsWith("\\")) {
          push(continuation.text, continuation.line, "fence", continuation.comment);
          continuation = null;
          pendingComment = "";
        }
        continue;
      }
      if (!prompted && !looksLikeCommand(text, knownBins)) continue;
      if (text.endsWith("\\")) {
        continuation = { text: text.replace(/\\$/, "").trim(), line: i + 1, comment: pendingComment };
        continue;
      }
      const trailing = text.match(/^(.*?)\s+#\s+(.+)$/);
      if (trailing && !/["'].*#.*["']/.test(text)) {
        push(trailing[1], i + 1, "fence", pendingComment || trailing[2]);
      } else {
        push(text, i + 1, "fence", pendingComment);
      }
      pendingComment = "";
      continue;
    }
    const heading = raw.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) {
      section = heading[1].replace(/[`*_]/g, "");
      continue;
    }
    for (const m of raw.matchAll(/`([^`\n]+)`/g)) {
      const cand = m[1].trim();
      if (cand.split(/\s+/).length < 2) continue;
      if (!looksLikeCommand(cand, knownBins)) continue;
      push(cand, i + 1, "inline", "");
    }
  }
  return out;
}

/** Script/target names referenced by documented commands (npm run x, make x, just x ...). */
export function extractDocumentedScripts(commands: ReadmeCommand[]): Set<string> {
  const names = new Set<string>();
  for (const c of commands) {
    const m = c.command.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)/);
    if (m && !["install", "i", "ci", "add", "init", "create", "x", "exec", "dlx", "publish", "link"].includes(m[1])) {
      names.add(m[1].replace(/[^a-z0-9_]/gi, "_").replace(/_+/g, "_").toLowerCase());
    }
    const mk = c.command.match(/^(?:make|just|task)\s+([A-Za-z0-9:_-]+)/);
    if (mk) names.add(mk[1].replace(/[^a-z0-9_]/gi, "_").toLowerCase());
  }
  return names;
}

function toolNameFor(command: string, taken: Set<string>): string {
  const base = `readme_${command
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 48)
    .replace(/_+$/, "")}`;
  let name = base;
  let n = 2;
  while (taken.has(name)) name = `${base}_${n++}`;
  taken.add(name);
  return name;
}

/** Turn parsed README commands into described, correctly annotated tools. */
export function commandsToDiscovery(
  repoRoot: string,
  commands: ReadmeCommand[],
  opts: { max?: number; skipScripts?: Set<string> } = {},
): AdapterDiscovery {
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  const taken = new Set<string>();
  const max = opts.max ?? 40;
  for (const c of commands) {
    if (tools.length >= max) break;
    const info = classifyCommand(c.command);
    const runnable = info.argv !== null && !info.shellSyntax && !info.placeholders && info.argv.length > 0;
    const scriptRef = c.command.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)\s*$/);
    if (scriptRef && opts.skipScripts?.has(scriptRef[1].replace(/[^a-z0-9_]/gi, "_").replace(/_+/g, "_").toLowerCase())) {
      continue;
    }
    const name = toolNameFor(c.command, taken);
    const where = `${c.source}:${c.line}${c.section ? `, "${c.section}"` : ""}`;
    const note = !runnable
      ? " Contains shell syntax or placeholders, so calling it only echoes the command for you to run by hand."
      : info.readOnly
        ? ""
        : " Executes a process; requires --allow-write.";
    const mutates = !info.readOnly;
    tools.push({
      name,
      description: `${c.description ? `${c.description}. ` : ""}Documented command: \`${c.command}\` (${where}).${note}`.slice(0, 600),
      inputSchema: runnable
        ? {
            type: "object",
            properties: {
              args: { type: "array", items: { type: "string" }, description: "Extra arguments appended to the documented command." },
            },
            additionalProperties: false,
          }
        : { type: "object", properties: {}, additionalProperties: false },
      mutates,
      annotations: {
        readOnlyHint: !mutates,
        destructiveHint: info.dangerous,
        idempotentHint: info.readOnly,
        openWorldHint: info.network,
      },
    });
    handlers[name] = async (args) => {
      if (!runnable || !info.argv) {
        return { documentedOnly: true, command: c.command, source: where, note: "Run this by hand; it needs a shell or values you must supply." };
      }
      const extra = Array.isArray(args.args) ? args.args.map(String) : [];
      return runCommand([...info.argv, ...extra], { cwd: repoRoot });
    };
  }
  return { tools, handlers };
}

function readIfSmall(path: string, maxBytes = 400_000): string | null {
  try {
    if (!existsSync(path) || statSync(path).size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function packageBins(repoRoot: string): string[] {
  const text = readIfSmall(join(repoRoot, "package.json"));
  if (!text) return [];
  try {
    const pkg = JSON.parse(text) as { name?: string; bin?: string | Record<string, string> };
    const bins = typeof pkg.bin === "string" ? [pkg.name ?? ""] : Object.keys(pkg.bin ?? {});
    return bins.filter(Boolean);
  } catch {
    return [];
  }
}

export type ReadmeDiscovery = AdapterDiscovery & { commands: ReadmeCommand[] };

/** Find README (and top-level docs/*.md) and surface documented commands as tools. */
export function discoverReadmeTools(
  repoRoot: string,
  opts: { skipScripts?: Set<string>; max?: number } = {},
): ReadmeDiscovery {
  const knownBins = packageBins(repoRoot);
  const files: string[] = [];
  for (const n of ["README.md", "readme.md", "README.markdown", "Readme.md"]) {
    if (existsSync(join(repoRoot, n))) {
      files.push(n);
      break;
    }
  }
  const docsDir = join(repoRoot, "docs");
  if (existsSync(docsDir)) {
    try {
      const names = readdirSync(docsDir)
        .filter((n) => /\.(md|markdown)$/i.test(n))
        .filter((n) => /(getting|start|usage|install|develop|contribut|setup|guide|readme|cli|run)/i.test(n))
        .sort()
        .slice(0, 6);
      for (const n of names) files.push(`docs/${n}`);
    } catch {
      /* ignore unreadable docs dir */
    }
  }
  const commands: ReadmeCommand[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const text = readIfSmall(join(repoRoot, f));
    if (!text) continue;
    for (const c of parseReadmeCommands(text, { source: f, knownBins })) {
      if (seen.has(c.command)) continue;
      seen.add(c.command);
      commands.push(c);
    }
  }
  const disc = commandsToDiscovery(repoRoot, commands, { max: opts.max, skipScripts: opts.skipScripts });
  return { ...disc, commands };
}
