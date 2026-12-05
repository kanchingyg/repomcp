import { spawn, spawnSync } from "node:child_process";
import { budgetExpired, noteCut } from "../budget.js";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { JsonSchema, RepomcpTool } from "../types.js";
import type { AdapterDiscovery, ToolHandler } from "./types.js";
import { addNote, exampleSuffix, type Example } from "../surface/examples.js";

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
  /** A global option of a parent command: it goes before the subcommand word (`tool --profile dev status`). */
  before?: boolean;
};

export type ParsedHelp = {
  subcommands: string[];
  flags: ParsedCliFlag[];
  positionals: ParsedCliFlag[];
  summary?: string;
};

const MUTATE_RE =
  /\b(write|delete|remove|rm\b|push|deploy|destroy|drop|insert|update|mutate|create|purge|truncate|kill|prune|uninstall|erase|login|logout|password|save|set|add|install|upload|send|publish|apply|rename|edit|init)\b/i;

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Remove terminal colour and cursor codes. */
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

/** Minimal environment for helper processes: nothing the operator configured for repomcp or its credentials. */
export function childEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "USERPROFILE", "SystemRoot"];
  return { ...Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), NO_COLOR: "1" };
}

/** Environment for a package manager: the minimal one plus proxy, CA and registry settings, never credentials. */
export function installEnv(): NodeJS.ProcessEnv {
  const net = /^(https?_proxy|all_proxy|no_proxy|ssl_cert_(file|dir)|requests_ca_bundle|curl_ca_bundle|node_extra_ca_certs|npm_config_\w+|uv_\w+|pip_\w+|cargo_\w+|rustup_\w+|go(proxy|sumdb|nosumdb|flags|path|cache|bin))$/i;
  const secret = /token|auth|password|secret|key|cookie/i;
  // CI=true: installers (pnpm) refuse to change node_modules without a terminal otherwise.
  return { ...childEnv(), CI: "true", ...Object.fromEntries(Object.entries(process.env).filter(([k]) => net.test(k) && !secret.test(k))) };
}

/** Environment for running a crawled tool: the operator's own, minus repomcp's settings. */
export function runEnv(): NodeJS.ProcessEnv {
  return { NO_COLOR: "1", ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("REPOMCP_"))) };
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

/** An error line is not help: "unknown argument: --help", "error: unrecognized option". */
const CRASH = /Traceback \(most recent call last\)|^\s+at .+\(.*:\d+:\d+\)|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ModuleNotFoundError|thread '.*' panicked|^panic: |error while loading shared libraries|Segmentation fault|command not found/im;

function looksCrashed(text: string): boolean {
  return CRASH.test(text) && !/^\s*(?:usage|options?|commands?|flags?)\b/im.test(text);
}

export function looksLikeHelp(text: string): boolean {
  // A program that dies on startup (missing dependency, broken install) prints a stack, not a command list.
  if (looksCrashed(text)) return false;
  return !/^(?:[\w.-]+:\s*)?(?:error:?\s*)?(?:unknown|unrecognized|invalid|illegal|unexpected|no such)\b[^\n]*$/i.test(text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "");
}

function mergeOutput(stdout: string, stderr: string): string {
  const parts = [stdout, stderr].map((s) => s.trim()).filter(Boolean);
  return parts.join("\n");
}

/** True when the program dies on startup (missing dependency, broken install): there is nothing to describe, only to fix. */
function crashesOnStart(binary: string, timeoutMs: number): boolean {
  const r = spawnSyncSafe(binary, ["--help"], timeoutMs);
  const text = r ? stripAnsi(mergeOutput(r.stdout, r.stderr)) : "";
  return r !== null && r.code !== 0 && looksCrashed(text);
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
    if (baseArgv.length > 0 && budgetExpired()) return null;
    const result = spawnSyncSafe(binary, argv, timeoutMs);
    if (result === null) continue;
    const text = stripAnsi(mergeOutput(result.stdout, result.stderr));
    if (text.length > 0 && looksLikeHelp(text)) return text;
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

export function flagPropertyName(long?: string, short?: string, positionalLabel?: string): string {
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

/** `<name>`, `[name]` / `[name ...]`, and a bare UPPERCASE word (`tool [METHOD] URL`). */
const USAGE_POSITIONAL_RE = /<([\w.-]+)>|\[([\w.-]+)(?:\s*\.\.\.)?\]|(?<=\s)([A-Z][A-Z0-9_]+)(?=\s|$)/g;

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

/** One argument per token in a usage line: `<jq filter>` and `[data variables ...]` are each one argument whose label has spaces; a trailing `...` only says "repeatable". */
function oneToken(usage: string): string {
  return usage
    .replace(/\s*(?:\.{3}|\u2026)/g, "")
    .replace(/<([^<>]*\s[^<>]*)>/g, (_m, l: string) => `<${l.trim().replace(/\s+/g, "_")}>`)
    .replace(/\[(?!-)([^[\]|]*\s[^[\]|]*)\]/g, (_m, l: string) => `[${l.trim().replace(/\s+/g, "_")}]`);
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
    if (!summary && /[a-z]{3,}.* .*[a-z]{3,}/i.test(trimmed) && !/^usage:?/i.test(trimmed) && !/^options?:|^positional arguments:|^[-{]/i.test(trimmed) && !/<[^>]*@[^>]*>|^[\w.-]+ v?\d[\w.+-]*$/.test(trimmed)) {
      const para = [trimmed];
      for (let j = i + 1; j < lines.length && lines[j].trim(); j++) para.push(lines[j].trim());
      summary = para.join(" ");
    }

    // argparse lists its subcommands as a bare `{run,install,...}` line under "positional arguments".
    const choices = /^\{([\w:.-]+(?:,[\w:.-]+)+)\}$/.exec(trimmed);
    if (choices && !/^usage:/i.test(lines[i - 1]?.trim() ?? "")) {
      for (const name of choices[1].split(",")) if (!seenSub.has(name)) (seenSub.add(name), subcommands.push(name));
      continue;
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
        // A name followed by a single space is a command only when it is lowercase: a capitalised word there starts a sentence ("Get help for commands with ...").
        const cmdMatch = line.match(/^\s{2,}([\w:@.-]+)\s{2,}/) ?? line.match(/^\s{2,}([a-z0-9@:._-][\w:@.-]*)\s+/);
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
      // `<jq filter>` is one argument whose label has a space.
      const usageBody = oneToken(trimmed.replace(/^usage:\s*/i, ""));
      const tokens = usageBody.split(/\s+/);
      let pastBinary = false;
      let inOption = false;
      for (const tok of tokens) {
        // `[--wait WAIT]`: the second token is the flag's value, not a positional.
        if (inOption) {
          if (tok.endsWith("]")) inOption = false;
          continue;
        }
        if (pastBinary && /^\[--?[\w-]/.test(tok) && !tok.endsWith("]")) {
          inOption = true;
          continue;
        }
        if (!pastBinary) {
          if (!/^[\w.-]+$/.test(tok) && !tok.includes("/")) continue;
          pastBinary = true;
          continue;
        }
        if (/^(options?|flags?|arguments?|commands?|\[options\]|\[flags\])$/i.test(tok)) break;
        if (tok.startsWith("-") || tok.startsWith("{") || tok.startsWith("[-")) continue;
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
    const at = lines.findIndex((l) => /^usage:/i.test(l.trim()));
    const usageLine = oneToken((at < 0 ? undefined : lines[at].trim().replace(/^usage:\s*/i, "") || lines.slice(at + 1).find((l) => l.trim())?.trim()) ?? "");
    if (usageLine) {
      USAGE_POSITIONAL_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = USAGE_POSITIONAL_RE.exec(usageLine)) !== null) {
        const required = m[1] ?? m[3];
        const optional = m[2];
        const label = required ?? optional;
        if (!label || /^(options?|flags?)$/i.test(label)) continue;
        // A bare UPPERCASE word is not always required (black SRC is waived by --code), so it never blocks a call.
        const optionalPos = Boolean(optional) || m[3] !== undefined;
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

const GENERIC_ARG = /^(dir|path|paths|file|files|target|input|url|name|arg|args|pkg|package|command|cmd|options?|flags?|opts)$/i;

/**
 * Usage-style help with one line per mode (`tool check [dir]`, `tool export <db> [--table <t>]`) and no command list:
 * one pseudo-subcommand per line. Needs two or more distinct bare mode words, so a lone `tool [file]` is never split.
 */
export function usageModes(help: string, binary: string, flags: ParsedCliFlag[]): { name: string; line: string; parsed: ParsedHelp }[] {
  const lines = stripAnsi(help).split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*usage:?\s*$/i.test(l));
  if (at < 0) return [];
  const bin = (binary.split(/[/\\]/).pop() ?? binary).replace(/\.(c|m)?js$/, "");
  const usage: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!l.trim() || !/^\s/.test(l)) break;
    usage.push(l.trim());
  }
  const found: { name: string; bare: boolean; rest: string; line: string }[] = [];
  for (const line of usage) {
    const tokens = line.replace(/^(?:npx|bunx|pnpm dlx|npm exec)\s+/, "").split(/\s+/);
    if ((tokens[0]?.split(/[/\\]/).pop() ?? "").replace(/\.(c|m)?js$/, "") !== bin) continue;
    const first = tokens[1] ?? "";
    const bare = /^[a-z][a-z0-9:-]*$/.test(first);
    const bracket = /^\[([a-z][a-z0-9-]*)\]$/.exec(first)?.[1];
    if (bare && !GENERIC_ARG.test(first)) found.push({ name: first, bare, rest: tokens.slice(2).join(" "), line });
    else if (bracket && !GENERIC_ARG.test(bracket)) found.push({ name: bracket, bare: false, rest: tokens.slice(2).join(" "), line });
  }
  if (new Set(found.filter((f) => f.bare).map((f) => f.name)).size < 2 || new Set(found.map((f) => f.name)).size !== found.length) return [];
  const inline = (rest: string) => new Set([...rest.matchAll(/--([\w-]+)/g)].map((m) => m[1]));
  const wantsAll = (rest: string) => /\[options\]|\[flags\]|\boptions\b/i.test(rest);
  const named = new Set(found.filter((f) => !wantsAll(f.rest)).flatMap((f) => [...inline(f.rest)]));
  return found.map((f) => {
    const mine = inline(f.rest);
    const own = flags.filter((fl) => (fl.long && mine.has(fl.long)) || (wantsAll(f.rest) && !(fl.long && named.has(fl.long))));
    const positionals: ParsedCliFlag[] = [];
    const bare = f.rest.replace(/\[?--[\w-]+(?:[ =]<[^>]+>)?\]?/g, " ");
    for (const m of bare.matchAll(/<([^>\s]+)>|\[([^\]\s]+)\]/g)) {
      const label = (m[1] ?? m[2]).replace(/\.\.\.$/, "");
      if (GENERIC_ARG.test(label) && /^(options?|flags?|opts)$/i.test(label)) continue;
      const name = flagPropertyName(undefined, undefined, label);
      if (positionals.some((x) => x.name === name)) continue;
      positionals.push({ name, takesValue: true, positional: true, optional: m[2] !== undefined, description: `Positional: ${label}` });
    }
    return { name: f.name, line: f.line, parsed: { subcommands: [], flags: own, positionals } };
  });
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
const READ_ONLY_WORDS = new Set(["list", "ls", "show", "get", "view", "status", "info", "describe", "version", "whoami", "search", "check", "audit", "scan", "lint", "verify", "validate", "diff", "report", "inspect", "analyze", "explain", "doctor", "resolve", "find", "trace", "eval", "evaluate", "query", "print", "cat", "dump", "stats", "count", "tree", "paths", "which", "about", "license", "licenses"]);
/** `validate-config`, `list-files`: a leading verb that only reads. (`check-out` and `find-and-replace` are why this list is short.) */
const LEADING_READ_WORDS = new Set(["eval", "evaluate", "query", "validate", "verify", "lint", "list", "show", "describe", "view"]);
/** A subcommand group whose children only print to stdout (shell completion scripts, man pages). */
const STDOUT_PARENTS = new Set(["completion", "completions", "man", "help"]);
/** Flags that make an otherwise read-only command write. They are left out of a read-only tool's schema. */
const WRITE_FLAGS = /^(apply|undo|write|yes|force|overwrite|in_place|inplace|delete|remove|update|install|backup|split\w*)$/;
const NEVER_READ_ONLY = new Set(["bash", "sh", "zsh", "dash", "env", "xargs", "sed", "awk", "find", "chmod", "chown", "tee", "dd", "python", "python3", "node", "perl", "ruby", "git", "ssh", "curl", "wget"]);

/** Flags that make a search/filter program write, run another program or open a port. Left out of a single command that is served read-only. */
const FILTER_UNSAFE_FLAGS = /^(exec|exec_batch|execute|pre|pre_glob|delete|rm|in_place|inplace|write|output|out|force|overwrite|install|upgrade|kill|edit|fix|apply|commit|push|publish|deploy|serve|listen|daemon|watch|clean|prune|update|yes|undo|remove|unsafe\w*|download|session|continue|save|backup|log_?file|split\w*|inplace)$/;
const FILTER_WORDS = /\b(search(?:es)?|find|grep|list|show|print|display|query|inspect|lint|check|validate|diff|count|extract|parse|process(?:or)?|filter|transform|select|template|render|convert|report(?:s)?|status|whether|monitor|ping|reachab\w*|uptime|latency)\b/i;
const NOT_FILTER_WORDS = /\b(server|serve|daemon|watch|deploy|install|publish|build|migrate|delete|remove|create|init|generate|edit|upload|sync|run|execute)\b/i;
/** A flag that turns a writing command into a preview, in order of preference. */
const PREVIEW_FLAGS = ["dry_run", "dryrun", "check", "diff"];
/** Other names a preview flag goes by. They also mean other things (cargo's --offline is about the network), so the flag's own help must say it only prints. */
const PREVIEW_ALIASES = ["offline", "noop", "no_act", "simulate", "preview", "print_only", "what_if", "whatif", "just_print", "list_only"];
const PREVIEW_EVIDENCE = /\b(print|show|display|output)\w*\b[^.]{0,40}\b(but|instead of|rather than|without)\b[^.]{0,30}\b(not|n't|never|actually)\b|\bdon['’]?t actually\b|\bwithout (actually )?(send|run|execut|apply|writ|chang|modif)|\bno (changes?|files?) (are |is )?(made|written|modified)|\bsimulat|\bdry[- ]run\b|\bpreview\b/i;

/**
 * A command with no subcommands is one tool that can do anything. It is served read-only only when its own help gives evidence:
 * a dry-run/check flag (always passed, never an argument), or a search/filter purpose with no server/build/install wording
 * (then the flags that write or exec are removed). Anything else stays a write tool.
 */
export function singleCommandSafety(parsed: ParsedHelp, purpose: string): { force: Record<string, unknown>; flags: ParsedCliFlag[]; hidden: ParsedCliFlag[] } | undefined {
  const preview = [...PREVIEW_FLAGS.map((n) => parsed.flags.find((f) => f.name === n && !f.takesValue)), ...PREVIEW_ALIASES.map((n) => parsed.flags.find((f) => f.name === n && !f.takesValue && PREVIEW_EVIDENCE.test(f.description ?? "")))].find(Boolean);
  if (preview) return { force: { [preview.name]: true }, hidden: [preview], flags: parsed.flags.filter((f) => f !== preview && !FILTER_UNSAFE_FLAGS.test(f.name) && !WRITE_FLAGS.test(f.name)) };
  if (FILTER_WORDS.test(purpose) && !NOT_FILTER_WORDS.test(purpose)) return { force: {}, hidden: [], flags: parsed.flags.filter((f) => !FILTER_UNSAFE_FLAGS.test(f.name) && !WRITE_FLAGS.test(f.name)) };
  return undefined;
}

export function suggestsMutating(path: string[], binary = ""): boolean {
  const bin = binary.split(/[/\\]/).pop() ?? "";
  if (NEVER_READ_ONLY.has(bin)) return true;
  const words = path.map((p) => p.toLowerCase());
  if (words.slice(0, -1).some((w) => STDOUT_PARENTS.has(w))) return false;
  const last = words[words.length - 1];
  const parts = last?.split("-") ?? [];
  return !(last && (READ_ONLY_WORDS.has(last) || (parts.length > 1 && (READ_ONLY_WORDS.has(parts[parts.length - 1]) || LEADING_READ_WORDS.has(parts[0])))));
}

export function buildArgv(
  binary: string,
  path: string[],
  parsed: ParsedHelp,
  args: Record<string, unknown>,
): string[] {
  const lead: string[] = [];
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
    // Options of a parent command (argparse, click, commander) are only accepted before the subcommand word.
    const out = f.before ? lead : argv;

    if (f.takesValue && !f.negatable) {
      const long = f.long;
      if (long) out.push(`--${long}=${String(v)}`);
      else if (f.short) {
        if (String(v).startsWith("-")) throw new Error(`Value for -${f.short} must not start with "-"`);
        out.push(`-${f.short}`, String(v));
      }
      continue;
    }

    const truthy = v === true || v === "true" || v === 1;
    const long = f.long ?? f.short;
    if (!long) continue;
    if (f.negatable) {
      if (truthy) out.push(`--${long}`);
      else out.push(`--no-${long}`);
    } else if (truthy) {
      if (f.short) out.push(`-${f.short}`);
      else out.push(`--${long}`);
    }
  }

  // "--" ends option parsing so a value like "-n" or "--output=x" stays a plain argument. Only then: a program that reads its argv by hand would see the "--" as its first argument.
  if (positionalValues.length) argv.push(...(positionalValues.some((v) => v.startsWith("-")) ? ["--"] : []), ...positionalValues);
  return [...lead, ...argv];
}

export function runBinaryAsync(
  binary: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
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

/** `[exit 1]`, or for a call that never ended: the cause a person-facing program gives (it waits for typing; stdin is closed). */
export function exitNote(code: number | null, timeoutMs: number): string {
  if (code === 0) return "";
  if (code === null) return `[exit timeout after ${Math.round(timeoutMs / 1000)}s: stopped. stdin is closed, so a program waiting for typed input never gets it]`;
  return `[exit ${code}]`;
}

const HELPER_SUB = /^(?:help|completions?|__complete\w*|man|mangen)$/i;

/** The options of a parent command that its subcommands take too, marked to go before the subcommand word. */
export function globalFlags(flags: ParsedCliFlag[]): ParsedCliFlag[] {
  return flags
    .filter((f) => !f.positional && !/^(help|h|version|V|usage)$/.test(f.name) && !(f.short === "h" && !f.long) && !(/\bversion\b/i.test(f.description ?? "") && !f.takesValue))
    .map((f) => ({ ...f, before: true }));
}

/** Add `extra` after `own`, skipping names `own` already has. */
export function addFlags(own: ParsedCliFlag[], extra: ParsedCliFlag[]): ParsedCliFlag[] {
  const seen = new Set(own.map((f) => f.name));
  const out = [...own];
  for (const f of extra) {
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    out.push(f);
  }
  return out;
}

/**
 * Crawled `--help` of a subcommand does not list the parent's options (argparse, click, commander), but they are accepted before it.
 * Skipped when any help already has a "Global Flags/Options" section (cobra, docker): the subcommands list those themselves.
 */
function withGlobals(nodes: CrawlNode[]): CrawlNode[] {
  if (!nodes.some((n) => n.help) || nodes.some((n) => /\bglobal (flags|options)\b/i.test(n.help))) return nodes;
  return nodes.map((n) => {
    if (!n.path.length || n.usage) return n;
    let inherited: ParsedCliFlag[] = [];
    for (let k = 0; k < n.path.length; k++) {
      const anc = nodes.find((m) => m.path.length === k && !m.usage && m.path.every((w, i) => w === n.path[i]));
      if (anc?.parsed.subcommands.length) inherited = addFlags(inherited, globalFlags(anc.parsed.flags));
    }
    return inherited.length ? { ...n, parsed: { ...n.parsed, flags: addFlags(n.parsed.flags, inherited) } } : n;
  });
}

export type CrawlNode = {
  path: string[];
  help: string;
  parsed: ParsedHelp;
  /** The usage line this mode came from, for modes split out of one help text. */
  usage?: string;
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
    if (nodes.length > 0 && budgetExpired()) {
      noteCut(`${nodes.length} commands read, ${queue.length + 1} left uncrawled`);
      break;
    }

    const help = runHelpSync(binary, path, timeoutMs);
    if (!help) continue;

    const parsed = parseHelpText(help);
    nodes.push({ path, help, parsed });

    if (path.length === 0 && parsed.subcommands.length === 0) {
      const modes = usageModes(help, binary, parsed.flags);
      for (const m of modes) nodes.push({ path: [m.name], help: m.line, parsed: m.parsed, usage: m.line });
      parsed.subcommands = modes.map((m) => m.name);
      continue;
    }

    if (level >= depth) continue;
    for (const sub of parsed.subcommands) {
      // `help <command>` and completion helpers repeat the real commands; crawling them doubles the tool list.
      if (HELPER_SUB.test(sub)) continue;
      queue.push({ path: [...path, sub], level: level + 1 });
    }
  }

  return nodes;
}

/** Machine-readable output the CLI offers: a `--json` switch, or a `--format`/`--output` flag that lists json. */
export function jsonPreference(parsed: ParsedHelp): { name: string; value: string | boolean } | undefined {
  const all = parsed.flags;
  const bool = all.find((f) => f.name === "json" && !f.takesValue);
  if (bool) return { name: bool.name, value: true };
  const val = all.find((f) => /^(format|output_format|output|out_format)$/.test(f.name) && f.takesValue && (f.enumValues?.includes("json") || /\bjson\b/i.test(f.description ?? "")));
  return val ? { name: val.name, value: "json" } : undefined;
}

function makeHandler(
  binary: string | (() => string),
  path: string[],
  parsed: ParsedHelp,
  timeoutMs: number,
): ToolHandler {
  const json = jsonPreference(parsed);
  return async (args: Record<string, unknown>) => {
    const withJson = json && args[json.name] === undefined ? { ...args, [json.name]: json.value } : args;
    const exe = typeof binary === "string" ? binary : binary();
    const argv = buildArgv(exe, path, parsed, withJson);
    const { stdout, stderr, code } = await runBinaryAsync(exe, argv, timeoutMs);
    const out = stripAnsi(stdout).trim();
    // Node runtime warnings (proxy agent, deprecations) are about the host, not the command: do not spend an agent's tokens on them.
    const err = stripAnsi(stderr).replace(/^\(node:\d+\) .*Warning.*\n?/gm, "").replace(/^\(Use `node --(?:trace-warnings|trace-deprecation).*\n?/gm, "").trim();
    return [out, err && `[stderr] ${err}`, exitNote(code, timeoutMs)].filter(Boolean).join("\n") || "(no output)";
  };
}

function makeTool(binary: string, node: CrawlNode, mutates: boolean, about?: string, examples: Example[] = []): RepomcpTool {
  const { path, parsed } = node;
  const name = toolNameFor(binary, path);
  const json = jsonPreference(parsed);
  const pathLabel = path.length > 0 ? path.join(" ") : binary.split(/[/\\]/).pop();
  const descSource = node.usage ? `${node.usage.replace(/<([^>]+)>/g, "$1")}${about ? ` - ${about}` : ""}` : parsed.summary ?? about ?? `Run ${pathLabel}`;
  const eg = exampleSuffix(examples);
  const room = 500 - eg.length;
  const description = `${descSource.length > room ? `${descSource.slice(0, room - 3)}...` : descSource}${eg}`;
  const inputSchema = buildInputSchema(parsed);
  if (examples.length) inputSchema.examples = examples.map((e) => e.args);
  if (json && inputSchema.properties?.[json.name]) inputSchema.properties[json.name].default = json.value;
  return {
    name,
    description,
    inputSchema,
    mutates,
    annotations: { readOnlyHint: !mutates, destructiveHint: mutates, idempotentHint: !mutates, openWorldHint: true },
  };
}

export async function crawlCliBinary(
  binary: string,
  opts?: { depth?: number; timeoutMs?: number; trusted?: boolean; about?: string; examples?: (path: string[], parsed: ParsedHelp) => Example[] },
): Promise<AdapterDiscovery> {
  const depth = opts?.depth ?? DEFAULT_DEPTH;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const resolvedBinary = resolveCliBinary(binary, opts?.trusted);

  let nodes = crawlNodes(resolvedBinary, depth, timeoutMs);
  // No usable help: still one tool, described by the manifest, with no arguments.
  if (nodes.length === 0 && opts?.about && !crashesOnStart(resolvedBinary, timeoutMs)) nodes = [{ path: [], help: "", parsed: { subcommands: [], flags: [], positionals: [] } }];
  if (nodes.length === 0) {
    return { tools: [], handlers: {} };
  }
  return discoveryFromNodes(resolvedBinary, resolvedBinary, nodes, { about: opts?.about, timeoutMs, examples: opts?.examples });
}

/**
 * Tools from already-read commands. `name` is what the tools are named after; `exe` is the program a call runs
 * (a path, or a function that finds it when the call happens, so nothing has to be installed to list the tools).
 */
export function discoveryFromNodes(
  name: string,
  exe: string | (() => string),
  nodes: CrawlNode[],
  opts?: { about?: string; timeoutMs?: number; examples?: (path: string[], parsed: ParsedHelp) => Example[] },
): AdapterDiscovery {
  const resolvedBinary = name;
  nodes = withGlobals(nodes);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};

  const toolNodes = nodes.filter(
    (n) => n.path.length > 0 || n.parsed.subcommands.length === 0,
  );

  for (let node of toolNodes) {
    // argparse and click repeat the subcommand word in its own usage line; it is the tool's name, not an argument.
    const pathNames = node.path.map((w) => w.toLowerCase().replace(/[^a-z0-9]+/g, "_"));
    if (pathNames.length) node = { ...node, parsed: { ...node.parsed, positionals: node.parsed.positionals.filter((p) => !pathNames.includes(p.name)) } };
    let mutates = suggestsMutating(node.path, resolvedBinary);
    // A read-only tool drops the flags that would make it write.
    let parsed = mutates ? node.parsed : { ...node.parsed, flags: node.parsed.flags.filter((f) => !WRITE_FLAGS.test(f.name)) };
    let force: Record<string, unknown> = {};
    let runParsed = parsed;
    if (mutates && node.path.length === 0 && !NEVER_READ_ONLY.has((resolvedBinary.split(/[/\\]/).pop() ?? ""))) {
      const safe = singleCommandSafety(node.parsed, [opts?.about, node.parsed.summary, node.usage].filter(Boolean).join(" "));
      if (safe) {
        mutates = false;
        force = safe.force;
        parsed = { ...node.parsed, flags: safe.flags };
        runParsed = { ...node.parsed, flags: [...safe.flags, ...safe.hidden] };
      }
    }
    const tool = makeTool(resolvedBinary, { ...node, parsed }, mutates, opts?.about, opts?.examples?.(node.path, parsed) ?? []);
    if (Object.keys(force).length) tool.description = addNote(tool.description, ` (read-only: always runs with --${Object.keys(force)[0].replace(/_/g, "-")})`);
    if (tools.some((t) => t.name === tool.name)) continue;
    tools.push(tool);
    const run = makeHandler(exe, node.path, runParsed, timeoutMs);
    handlers[tool.name] = Object.keys(force).length ? (args) => run({ ...args, ...force }) : run;
  }

  // Any program that answers `--version` gets a fixed, read-only call that proves the binary runs, unless it already has a plain version command.
  const rootFlag = nodes.find((n) => n.path.length === 0)?.parsed.flags.find((f) => f.name === "version" && !f.takesValue && (f.long || f.short));
  if (rootFlag && tools.length && !tools.some((t) => !t.mutates && /(^|_)version$/.test(t.name) && !(t.inputSchema.required ?? []).length)) {
    const bin = resolvedBinary.split(/[/\\]/).pop() ?? "cli";
    const name = `${sanitizeToolPart(bin)}_version`;
    if (!tools.some((t) => t.name === name)) {
      tools.push({
        name,
        description: `Print the version of ${bin} (read-only)`,
        inputSchema: { type: "object", properties: {} },
        mutates: false,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      });
      const argv = [rootFlag.long ? `--${rootFlag.long}` : `-${rootFlag.short}`];
      handlers[name] = async () => {
        const r = await runBinaryAsync(typeof exe === "string" ? exe : exe(), argv, timeoutMs);
        return stripAnsi(`${r.stdout}${r.stderr}`).trim() || "(no output)";
      };
    }
  }

  return { tools, handlers };
}
