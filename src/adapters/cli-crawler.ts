import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { JsonSchema, RepomcpTool } from "../types.js";
import type { AdapterDiscovery, ToolHandler } from "./types.js";

export type ParsedCliFlag = {
  /** Stable property name for JSON schema / handler */
  name: string;
  long?: string;
  short?: string;
  takesValue: boolean;
  /** `--[no-]flag` style boolean */
  negatable?: boolean;
  description?: string;
  defaultValue?: string;
  enumValues?: string[];
  positional?: boolean;
  optional?: boolean;
};

export type ParsedHelp = {
  subcommands: string[];
  flags: ParsedCliFlag[];
  positionals: ParsedCliFlag[];
  summary?: string;
};

const MUTATE_RE =
  /\b(write|delete|remove|rm\b|push|deploy|destroy|drop|insert|update|mutate|create|purge|truncate|kill|prune|uninstall|erase|login|logout|password|save|set|add|install|upload|send|publish|apply|rename|edit|init)\b/i;

/** Minimal environment for helper processes: nothing the operator configured for repomcp or its credentials. */
export function childEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "USERPROFILE", "SystemRoot"];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}

/** Environment for running a crawled tool: the operator's own, minus repomcp's settings. */
export function runEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("REPOMCP_")));
}

const DEFAULT_DEPTH = 2;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_HELP_BYTES = 512 * 1024;

function safeBinaryRoots(): string[] {
  const roots = [tmpdir(), homedir()];
  if (process.platform === "win32") {
    for (const envKey of ["ProgramFiles", "ProgramFiles(x86)", "SystemRoot"]) {
      const v = process.env[envKey];
      if (v) roots.push(v);
    }
  } else {
    roots.push("/usr", "/usr/local", "/bin", "/opt");
  }
  return roots.map((r) => resolve(r));
}

function isUnderSafeRoot(absPath: string, roots: string[]): boolean {
  const target = resolve(absPath);
  return roots.some((root) => target === root || target.startsWith(`${root}\\`) || target.startsWith(`${root}/`));
}

export function resolveCliBinary(binary: string, trusted = false): string {
  const trimmed = binary.trim();
  if (!trimmed) {
    throw new Error("CLI binary name is required");
  }
  if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    const abs = resolve(trimmed);
    try {
      accessSync(abs, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    } catch {
      throw new Error(`CLI binary not executable: ${trimmed}`);
    }
    if (!trusted && !isUnderSafeRoot(abs, safeBinaryRoots())) {
      throw new Error(`CLI binary path is outside allowed roots: ${trimmed}`);
    }
    return abs;
  }
  const lookupCmd = process.platform === "win32" ? "where" : "which";
  const found = spawnSync(lookupCmd, [trimmed], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  if (found.status === 0 && found.stdout.trim()) {
    const first = found.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (first) return first;
  }
  throw new Error(`CLI binary not found on PATH: ${trimmed}`);
}

function mergeOutput(stdout: string, stderr: string): string {
  const parts = [stdout, stderr].map((s) => s.trim()).filter(Boolean);
  return parts.join("\n");
}

function runHelpSync(
  binary: string,
  baseArgv: string[],
  timeoutMs: number,
): string | null {
  const variants: string[][] = [
    [...baseArgv, "--help"],
    [...baseArgv, "-h"],
    [...baseArgv, "help"],
  ];
  for (const argv of variants) {
    const result = spawnSyncSafe(binary, argv, timeoutMs);
    if (result === null) continue;
    const text = mergeOutput(result.stdout, result.stderr);
    if (text.length > 0) return text;
  }
  return null;
}

function spawnSyncSafe(
  binary: string,
  argv: string[],
  timeoutMs: number,
): { stdout: string; stderr: string; code: number | null } | null {
  try {
    const child = spawnSync(binary, argv, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: MAX_HELP_BYTES,
      windowsHide: true,
      shell: false,
      killSignal: "SIGKILL",
      env: childEnv(),
    });
    if (child.error && child.status === null && !child.stdout && !child.stderr) {
      return null;
    }
    return {
      stdout: typeof child.stdout === "string" ? child.stdout : "",
      stderr: typeof child.stderr === "string" ? child.stderr : "",
      code: child.status,
    };
  } catch {
    return null;
  }
}

function sanitizeToolPart(s: string): string {
  return s
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function toolNameFor(binary: string, path: string[]): string {
  const base = sanitizeToolPart(binary.split(/[/\\]/).pop() ?? binary);
  if (path.length === 0) return `cli_${base}`;
  return `cli_${base}_${path.map(sanitizeToolPart).join("_")}`;
}

function flagPropertyName(long?: string, short?: string, positionalLabel?: string): string {
  if (positionalLabel) {
    const inner = positionalLabel.replace(/^[[\]<]+|[\]>]+$/g, "");
    const cleaned = sanitizeToolPart(inner);
    if (cleaned) return cleaned;
  }
  if (long) return sanitizeToolPart(long.replace(/^--/, "").replace(/^no-/, "no_"));
  if (short) return `flag_${short}`;
  return "arg";
}

function parseEnumFromDescription(desc: string): string[] | undefined {
  const paren = desc.match(/\(([^)]+)\)/);
  if (!paren) return undefined;
  const inner = paren[1];
  if (/^default\s*:/i.test(inner)) return undefined;
  if (!inner.includes("|") && !/^(yes|no|true|false)$/i.test(inner)) {
    if (/^[a-z0-9_-]+$/i.test(inner.trim())) return undefined;
  }
  const parts = inner.split("|").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return undefined;
  return parts;
}

function parseDefaultFromText(text: string): string | undefined {
  const m = text.match(/\[default[:\s]+([^\]]+)\]/i) ?? text.match(/\(default[:\s]+([^)]+)\)/i);
  return m?.[1]?.trim();
}

// -s, --long VALUE  desc  |  --long=VALUE  desc  |  --long <v>  desc  |  --long int  desc  |  --long  desc
const FLAG_LINE_RE =
  /^\s*(?:(-[A-Za-z])(?:\s*,\s*|\s+))?(--(?:\[no-\])?\w[\w-]*)(?:\s+(-[A-Za-z])(?=\s))?(?:[=\s]\s*(<[^>]+>|\[[^\]]+\]|[A-Z][A-Z0-9_]*(?:\.\.\.)?|(?:string|strings|int|uint|float|number|duration|file|path|list|text|integer|boolean|bool|choice)))?(?:\s+|$)(.*)$/;

const USAGE_POSITIONAL_RE = /<?([\w.-]+)>?|\[([\w.-]+)\]/g;

/** Rich/typer help draws boxes: turn `╭─ Options ─╮` into `Options:` and drop the `│` borders. */
export function unbox(help: string): string {
  return help
    .split(/\r?\n/)
    .map((l) => {
      const top = /^\s*[╭┌]─+\s*(.*?)\s*─*[╮┐]\s*$/.exec(l);
      if (top) return `\n${top[1]}:`;
      if (/^\s*[╰└]─+[╯┘]\s*$/.test(l)) return "";
      const row = /^\s*[│┃]\s?(.*?)\s*[│┃]?\s*$/.exec(l);
      return row ? `  ${row[1]}` : l;
    })
    .join("\n");
}

export function parseHelpText(help: string): ParsedHelp {
  const lines = unbox(help).split(/\r?\n/);
  const subcommands: string[] = [];
  const flags: ParsedCliFlag[] = [];
  const positionals: ParsedCliFlag[] = [];
  let summary: string | undefined;
  let inCommands = false;
  let cmdIndent = -1;
  const seenSub = new Set<string>();
  const seenFlag = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!summary && /[a-z]{3,}.* .*[a-z]{3,}/i.test(trimmed) && !/^usage:?/i.test(trimmed) && !/^options?:/i.test(trimmed) && !/<[^>]*@[^>]*>|^[\w.-]+ v?\d[\w.+-]*$/.test(trimmed)) {
      const para = [trimmed];
      for (let j = i + 1; j < lines.length && lines[j].trim(); j++) para.push(lines[j].trim());
      summary = para.join(" ");
    }

    if (!/^\s/.test(line) && /^[\w ]*commands?:?$/i.test(trimmed) || /^available commands/i.test(trimmed)) {
      inCommands = true;
      cmdIndent = -1;
      continue;
    }
    if (inCommands) {
      if (trimmed === "" || /^options?:/i.test(trimmed) || /^flags?:/i.test(trimmed) || /^arguments?:/i.test(trimmed)) {
        inCommands = false;
      } else {
        const cmdMatch = line.match(/^\s{2,}([\w:@.-]+)\s{2,}/) ?? line.match(/^\s{2,}([\w:@.-]+)\s+/);
        if (cmdMatch && (cmdIndent < 0 || line.search(/\S/) === cmdIndent)) {
          if (cmdIndent < 0) cmdIndent = line.search(/\S/);
          const name = cmdMatch[1].replace(/[:,]+$/, "");
          if (name && !seenSub.has(name) && !/^-/.test(name)) {
            seenSub.add(name);
            subcommands.push(name);
          }
          continue;
        }
      }
    }

    const flagMatch = FLAG_LINE_RE.exec(line);
    if (flagMatch) {
      const short = (flagMatch[1] ?? flagMatch[3])?.slice(1);
      let longRaw = flagMatch[2];
      const valueKind = /^<?bool(ean)?>?$/i.test(flagMatch[4] ?? "") ? undefined : flagMatch[4];
      let rest = (flagMatch[5] ?? "").trim();
      const nextLine = lines[i + 1] ?? "";
      if (!rest && nextLine.trim() && !/^\s*-/.test(nextLine) && nextLine.search(/\S/) > line.search(/\S/)) rest = nextLine.trim();
      const negatable = longRaw.includes("[no-]");
      longRaw = longRaw.replace(/\[no-\]/, "no-");
      const long = longRaw.startsWith("--") ? longRaw.slice(2) : longRaw;
      const takesValue = Boolean(valueKind);
      const name = flagPropertyName(longRaw, short);
      if (seenFlag.has(name)) continue;
      seenFlag.add(name);
      const enumValues = parseEnumFromDescription(rest);
      const defaultValue = parseDefaultFromText(rest) ?? parseDefaultFromText(line);
      flags.push({
        name,
        long: long.replace(/^no-/, ""),
        short,
        takesValue,
        negatable,
        description: rest || undefined,
        defaultValue,
        enumValues,
      });
      continue;
    }

    if (/^(positional )?arguments?:?$/i.test(trimmed)) {
      for (let j = i + 1; j < lines.length && (!lines[j].trim() || /^\s/.test(lines[j])); j++) {
        const am = /^\s+(<([\w][\w.-]*)>|\[([\w][\w.-]*)\])(?:\.\.\.)?(?:\s{2,}(.*))?$/.exec(lines[j]);
        if (!am) continue;
        const label = am[2] ?? am[3];
        const pname = flagPropertyName(undefined, undefined, label);
        if (seenFlag.has(pname)) continue;
        seenFlag.add(pname);
        const next = lines[j + 1]?.trim();
        positionals.push({ name: pname, takesValue: true, positional: true, optional: Boolean(am[3]), description: am[4]?.trim() || next || `Positional: ${label}` });
      }
      continue;
    }

    if (/^usage:/i.test(trimmed)) {
      const usageBody = trimmed.replace(/^usage:\s*/i, "");
      const tokens = usageBody.split(/\s+/);
      let pastBinary = false;
      for (const tok of tokens) {
        if (!pastBinary) {
          if (!/^[\w.-]+$/.test(tok) && !tok.includes("/")) continue;
          pastBinary = true;
          continue;
        }
        if (/^(options?|flags?|arguments?|commands?|\[options\]|\[flags\])$/i.test(tok)) break;
        if (tok.startsWith("-")) continue;
        let optional = false;
        let label = tok;
        if (label.startsWith("[") && label.endsWith("]")) {
          optional = true;
          label = label.slice(1, -1);
        }
        if (label.startsWith("<") && label.endsWith(">")) {
          label = label.slice(1, -1);
        }
        const pname = flagPropertyName(undefined, undefined, label);
        if (seenFlag.has(pname)) continue;
        seenFlag.add(pname);
        positionals.push({
          name: pname,
          takesValue: true,
          positional: true,
          optional,
          description: `Positional: ${label}`,
        });
      }
    }
  }

  if (positionals.length === 0) {
    const usageLine = lines.find((l) => /^usage:/i.test(l.trim()));
    if (usageLine) {
      USAGE_POSITIONAL_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = USAGE_POSITIONAL_RE.exec(usageLine)) !== null) {
        const required = m[1];
        const optional = m[2];
        const label = required ?? optional;
        if (!label || /^(options?|flags?)$/i.test(label)) continue;
        const optionalPos = Boolean(optional);
        const pname = flagPropertyName(undefined, undefined, label);
        if (seenFlag.has(pname)) continue;
        seenFlag.add(pname);
        positionals.push({
          name: pname,
          takesValue: true,
          positional: true,
          optional: optionalPos,
          description: `Positional: ${label}`,
        });
      }
    }
  }

  return { subcommands, flags, positionals, summary };
}

function buildInputSchema(parsed: ParsedHelp): JsonSchema {
  const properties: Record<string, { type?: string; description?: string; enum?: string[]; default?: string }> =
    {};
  const required: string[] = [];

  for (const f of [...parsed.flags, ...parsed.positionals]) {
    const prop: { type?: string; description?: string; enum?: string[]; default?: string } = {
      description: f.description,
    };
    if (f.enumValues?.length) {
      prop.enum = f.enumValues;
      prop.type = "string";
    } else if (f.takesValue && !f.negatable) {
      prop.type = "string";
    } else {
      prop.type = "boolean";
    }
    if (f.defaultValue !== undefined) prop.default = f.defaultValue;
    properties[f.name] = prop;
    if (f.positional && !f.optional) required.push(f.name);
  }

  return {
    type: "object",
    properties,
    required: required.length > 0 ? required : undefined,
    additionalProperties: false,
  };
}

/** Subcommands that only read. Every other CLI tool can run arbitrary programs or change state, so it needs --allow-write. */
const READ_ONLY_WORDS = new Set(["list", "ls", "show", "get", "view", "status", "info", "describe", "version", "whoami", "search"]);
const NEVER_READ_ONLY = new Set(["bash", "sh", "zsh", "dash", "env", "xargs", "sed", "awk", "find", "chmod", "chown", "tee", "dd", "python", "python3", "node", "perl", "ruby", "git", "ssh", "curl", "wget"]);

export function suggestsMutating(path: string[], binary = ""): boolean {
  const bin = binary.split(/[/\\]/).pop() ?? "";
  if (NEVER_READ_ONLY.has(bin)) return true;
  const last = path[path.length - 1]?.toLowerCase();
  return !(last && READ_ONLY_WORDS.has(last));
}

export function buildArgv(
  binary: string,
  path: string[],
  parsed: ParsedHelp,
  args: Record<string, unknown>,
): string[] {
  const argv: string[] = [...path];
  const positionalValues: string[] = [];

  for (const f of parsed.positionals) {
    const v = args[f.name];
    if (v === undefined || v === null) continue;
    positionalValues.push(String(v));
  }

  for (const f of parsed.flags) {
    if (f.positional) continue;
    const v = args[f.name];
    if (v === undefined || v === null) continue;

    if (f.takesValue && !f.negatable) {
      const long = f.long;
      if (long) argv.push(`--${long}=${String(v)}`);
      else if (f.short) {
        if (String(v).startsWith("-")) throw new Error(`Value for -${f.short} must not start with "-"`);
        argv.push(`-${f.short}`, String(v));
      }
      continue;
    }

    const truthy = v === true || v === "true" || v === 1;
    const long = f.long ?? f.short;
    if (!long) continue;
    if (f.negatable) {
      if (truthy) argv.push(`--${long}`);
      else argv.push(`--no-${long}`);
    } else if (truthy) {
      if (f.short) argv.push(`-${f.short}`);
      else argv.push(`--${long}`);
    }
  }

  // "--" ends option parsing so a value like "-n" or "--output=x" stays a plain argument
  if (positionalValues.length) argv.push("--", ...positionalValues);
  return argv;
}

export function runBinaryAsync(
  binary: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
      env: runEnv(),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const kill = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    };
    // A child that ignores SIGTERM must not hold the call open, so kill hard and settle here.
    const timer = setTimeout(() => {
      kill();
      finish(null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_HELP_BYTES) kill();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > MAX_HELP_BYTES) kill();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on("close", finish);
  });
}

type CrawlNode = {
  path: string[];
  help: string;
  parsed: ParsedHelp;
};

function crawlNodes(
  binary: string,
  depth: number,
  timeoutMs: number,
): CrawlNode[] {
  const nodes: CrawlNode[] = [];
  const queue: { path: string[]; level: number }[] = [{ path: [], level: 0 }];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const { path, level } = queue.shift()!;
    const key = path.join("\0");
    if (visited.has(key)) continue;
    visited.add(key);

    const help = runHelpSync(binary, path, timeoutMs);
    if (!help) continue;

    const parsed = parseHelpText(help);
    nodes.push({ path, help, parsed });

    if (level >= depth) continue;
    for (const sub of parsed.subcommands) {
      queue.push({ path: [...path, sub], level: level + 1 });
    }
  }

  return nodes;
}

function makeHandler(
  binary: string,
  path: string[],
  parsed: ParsedHelp,
  timeoutMs: number,
): ToolHandler {
  return async (args: Record<string, unknown>) => {
    const argv = buildArgv(binary, path, parsed, args);
    const { stdout, stderr, code } = await runBinaryAsync(binary, argv, timeoutMs);
    return {
      argv: [binary, ...argv],
      exitCode: code,
      stdout,
      stderr,
    };
  };
}

function makeTool(
  binary: string,
  node: CrawlNode,
): RepomcpTool {
  const { path, parsed } = node;
  const name = toolNameFor(binary, path);
  const pathLabel = path.length > 0 ? path.join(" ") : binary;
  const descSource = parsed.summary ?? `Run ${pathLabel}`;
  const description =
    descSource.length > 500 ? `${descSource.slice(0, 497)}...` : descSource;
  const mutates = suggestsMutating(path, binary);

  return {
    name,
    description,
    inputSchema: buildInputSchema(parsed),
    mutates,
    annotations: {
      readOnlyHint: !mutates,
      destructiveHint: mutates,
      idempotentHint: !mutates,
      openWorldHint: true,
    },
  };
}

export async function crawlCliBinary(
  binary: string,
  opts?: { depth?: number; timeoutMs?: number; trusted?: boolean },
): Promise<AdapterDiscovery> {
  const depth = opts?.depth ?? DEFAULT_DEPTH;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const resolvedBinary = resolveCliBinary(binary, opts?.trusted);

  const nodes = crawlNodes(resolvedBinary, depth, timeoutMs);
  if (nodes.length === 0) {
    return { tools: [], handlers: {} };
  }

  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};

  const toolNodes = nodes.filter(
    (n) => n.path.length > 0 || n.parsed.subcommands.length === 0,
  );

  for (const node of toolNodes) {
    const tool = makeTool(resolvedBinary, node);
    if (tools.some((t) => t.name === tool.name)) continue;
    tools.push(tool);
    handlers[tool.name] = makeHandler(resolvedBinary, node.path, node.parsed, timeoutMs);
  }

  if (tools.length === 0 && nodes[0]) {
    const root = nodes[0];
    const tool = makeTool(resolvedBinary, root);
    tools.push(tool);
    handlers[tool.name] = makeHandler(resolvedBinary, root.path, root.parsed, timeoutMs);
  }

  return { tools, handlers };
}
