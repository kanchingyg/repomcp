import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { resolvePathUnderRepoRoot } from "../path-containment.js";
import type { ParsedCliFlag, ParsedHelp } from "../adapters/cli-crawler.js";

/**
 * Real invocations from the README, read as data. Nothing runs: code blocks are split into shell-like tokens, matched to a command
 * by its name, and mapped onto the options the tool already has. A line that uses an option the tool does not know is dropped.
 */
export type Example = { /** The command as the README writes it, from the command word on. */ text: string; /** The same call as tool arguments. */ args: Record<string, unknown> };

const README_FILES = ["README.md", "README.rst", "README.txt", "README", "readme.md", "Readme.md"];
const PROMPT = /^(?:\$|%|>|#>|PS>|❯|»)\s+/;
/** Words that only start a program: they are not part of what the tool is called with. */
const RUNNER = /^(?:sudo|doas|python[\d.]*|py|node|bash|sh|zsh|ruby|perl|php|npx|bunx?|deno|tsx|ts-node|uvx?|pipx|pnpx|run|exec|dlx|go|cargo|time|nice|env|--|-m|-u)$/;

const cache = new Map<string, string[][]>();

/** Split a command line the way a shell would, up to the first pipe, redirect or `;`. Undefined when it is not one plain command. */
export function shellTokens(line: string): string[] | undefined {
  const out: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" || ch === '"') {
      const e = line.indexOf(ch, i + 1);
      if (e < 0) return undefined;
      cur += line.slice(i + 1, e);
      has = true;
      i = e;
    } else if (ch === "\\" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else if (ch === "|" || ch === ";" || ch === "&" || ch === ">" || ch === "<") {
      break;
    } else if (ch === "#" && !has) {
      break;
    } else if (ch === "`" || (ch === "$" && line[i + 1] === "(")) {
      return undefined;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

/** Every command line the README shows: fenced blocks, indented blocks and inline code spans, continuations joined, prompts removed. */
export function readmeCommandLines(root: string): string[][] {
  const hit = cache.get(root);
  if (hit) return hit;
  let text = "";
  for (const f of README_FILES) {
    const p = join(root, f);
    if (!existsSync(p)) continue;
    try {
      text = readFileSync(p, "utf8").slice(0, 300_000);
      break;
    } catch {
      /* next */
    }
  }
  const raw: string[] = [];
  for (const m of text.matchAll(/(?:```|~~~)[^\n]*\n([\s\S]*?)(?:```|~~~)/g)) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      let l = lines[i];
      while (/\\\s*$/.test(l) && i + 1 < lines.length) l = `${l.replace(/\\\s*$/, " ")}${lines[++i].trim()}`;
      raw.push(l);
    }
  }
  for (const m of text.matchAll(/`([^`\n]{3,200})`/g)) raw.push(m[1]);
  for (const m of text.matchAll(/^(?: {4}|\t)(\S.*)$/gm)) raw.push(m[1]);
  const lines: string[][] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const l = r.trim().replace(PROMPT, "");
    if (!l || l.startsWith("#") || /^(?:C:\\|PS )/.test(l) || seen.has(l)) continue;
    // `<file>`, `[options]` and `...` are usage syntax, not something that was typed.
    if (/<[^>\s][^>]*>|\[[^\]]*\]|\.\.\.|\{[^}]*\}/.test(l)) continue;
    seen.add(l);
    const t = shellTokens(l);
    if (t && t.length) lines.push(t);
  }
  cache.set(root, lines);
  return lines;
}

const word = (t: string) => basename(t).replace(/^\.\//, "");

/** Names a command is invoked by in a README: the bin, a script's file name with and without its extension. */
export function commandNames(...names: string[]): Set<string> {
  const out = new Set<string>();
  for (const n of names) {
    if (!n) continue;
    const b = basename(n);
    out.add(b);
    out.add(b.replace(/\.[A-Za-z0-9]+$/, ""));
  }
  return out;
}

const quoteTok = (t: string) => (/^[\w@%+=:,./~-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`);

/** Where the command word sits in a line: only runner words (and `NAME=value` settings) may come before it. */
function commandAt(tokens: string[], names: Set<string>): number {
  for (let i = 0; i < tokens.length && i < 5; i++) {
    const t = tokens[i];
    if (names.has(word(t)) && !t.startsWith("-")) return i;
    if (!RUNNER.test(t) && !/^\w+=/.test(t)) return -1;
  }
  return -1;
}

type FlagIndex = { long: Map<string, ParsedCliFlag>; short: Map<string, ParsedCliFlag> };
function indexFlags(flags: ParsedCliFlag[]): FlagIndex {
  const long = new Map<string, ParsedCliFlag>();
  const short = new Map<string, ParsedCliFlag>();
  for (const f of flags) {
    if (f.positional) continue;
    if (f.long) long.set(f.long, f);
    if (f.short) short.set(f.short, f);
  }
  return { long, short };
}

/** The tokens after the command word as arguments of one tool, or undefined when they do not fit it. */
export function tokensToArgs(rest: string[], path: string[], parsed: ParsedHelp): Record<string, unknown> | undefined {
  const idx = indexFlags(parsed.flags);
  const args: Record<string, unknown> = {};
  const words: string[] = [];
  let p = 0;
  const take = (f: ParsedCliFlag, v: string | undefined) => {
    if (f.takesValue && !f.negatable) {
      if (v === undefined) return false;
      args[f.name] = v;
    } else args[f.name] = true;
    return true;
  };
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === "--") {
      words.push(...rest.slice(i + 1).map((w) => `\0${w}`));
      break;
    }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const key = eq < 0 ? t.slice(2) : t.slice(2, eq);
      const f = idx.long.get(key) ?? (key.startsWith("no-") ? idx.long.get(key.slice(3)) : undefined);
      if (!f) return undefined;
      if (f.negatable && key.startsWith("no-")) {
        args[f.name] = false;
        continue;
      }
      const v = eq >= 0 ? t.slice(eq + 1) : f.takesValue ? rest[++i] : undefined;
      if (!take(f, v)) return undefined;
    } else if (t.startsWith("-") && t.length > 1 && !/^-\d/.test(t)) {
      const f = idx.short.get(t[1]);
      if (!f) return undefined;
      if (f.takesValue) {
        const v = t.length > 2 ? t.slice(t[2] === "=" ? 3 : 2) : rest[++i];
        if (!take(f, v)) return undefined;
      } else {
        for (const c of t.slice(1)) {
          const g = idx.short.get(c);
          if (!g || g.takesValue) return undefined;
          args[g.name] = true;
        }
      }
    } else if (p < path.length) {
      if (t !== path[p]) return undefined;
      p++;
    } else words.push(t);
  }
  if (p < path.length) return undefined;
  const pos = parsed.positionals;
  const values = words.map((w) => (w.startsWith("\0") ? w.slice(1) : w));
  if (values.length > pos.length) return undefined;
  if (pos.some((q, k) => !q.optional && values[k] === undefined)) return undefined;
  values.forEach((v, k) => (args[pos[k].name] = v));
  return args;
}

/** A relative path the README uses that exists in the repo becomes absolute (the tool does not run in the repo); `~` becomes the home directory. */
function resolveValue(v: unknown, root: string): unknown {
  if (typeof v !== "string") return v;
  if (v === "~" || v.startsWith("~/")) return join(homedir(), v.slice(1));
  if (isAbsolute(v) || v.startsWith("-") || /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || v.includes("\0")) return v;
  try {
    return resolvePathUnderRepoRoot(root, v);
  } catch {
    return v;
  }
}

const NOISE = /^(?:-h|--help|--version|-V|help|version)$/;

/**
 * Up to two README invocations of one tool. `names` are the words the README calls the command by, `path` the subcommand words,
 * `parsed` the tool's options (inherited global options included). Each result carries the line and the same call as arguments.
 */
export function examplesFor(root: string, names: Set<string>, path: string[], parsed: ParsedHelp, max = 2): Example[] {
  const out: Example[] = [];
  const seen = new Set<string>();
  for (const tokens of readmeCommandLines(root)) {
    const at = commandAt(tokens, names);
    if (at < 0) continue;
    const rest = tokens.slice(at + 1);
    if (rest.some((t) => NOISE.test(t))) continue;
    // A root command with subcommands is not itself a tool: its lines belong to a subcommand.
    const args = tokensToArgs(rest, path, parsed);
    if (!args) continue;
    const text = [word(tokens[at]), ...rest].map(quoteTok).join(" ");
    if (seen.has(text) || text.length > 120) continue;
    seen.add(text);
    out.push({ text, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, resolveValue(v, root)])) });
    if (out.length >= max) break;
  }
  // The one that says the most first.
  return out.sort((a, b) => Object.keys(b.args).length - Object.keys(a.args).length);
}

/** Free arguments (a script whose options are not readable): the README lines that call it, as argument lists. */
export function freeExamples(root: string, names: Set<string>, max = 2): Example[] {
  const out: Example[] = [];
  const seen = new Set<string>();
  for (const tokens of readmeCommandLines(root)) {
    const at = commandAt(tokens, names);
    if (at < 0) continue;
    const rest = tokens.slice(at + 1);
    if (rest.some((t) => NOISE.test(t) || t.includes("\0"))) continue;
    const text = [word(tokens[at]), ...rest].map(quoteTok).join(" ");
    if (seen.has(text) || text.length > 120) continue;
    seen.add(text);
    out.push({ text, args: { args: rest.map((t) => resolveValue(t, root)) } });
    if (out.length >= max) break;
  }
  return out.sort((a, b) => (b.args.args as unknown[]).length - (a.args.args as unknown[]).length);
}

/** ` (example: check.py --path ~/Downloads)` for a tool description, cut to stay lean. essence.ts keeps this tail out of its sentence cleaning. */
export function exampleSuffix(ex: Example[]): string {
  return ex.length ? ` (example: ${ex.map((e) => e.text.replace(/[()]/g, "")).join("; ")})`.slice(0, 200) : "";
}

/** README invocations of one task runner target with arguments (`just greet world`, `make deploy ENV=prod`, `npm run dev -- --port 3000`). */
export function taskExamples(root: string, runner: "make" | "just" | "npm", task: string, max = 1): Example[] {
  const out: Example[] = [];
  const names = new Set([runner]);
  for (const tokens of readmeCommandLines(root)) {
    const at = commandAt(tokens, names);
    if (at < 0) continue;
    let rest = tokens.slice(at + 1);
    if (runner === "npm") {
      if (rest[0] !== "run" && rest[0] !== "run-script") continue;
      rest = rest.slice(1);
    }
    if (rest[0] !== task) continue;
    let args = rest.slice(1);
    if (runner === "npm" && args[0] === "--") args = args.slice(1);
    if (!args.length || args.some((t) => NOISE.test(t) || t.includes("\0"))) continue;
    out.push({ text: [runner, ...(runner === "npm" ? ["run"] : []), task, ...args].map(quoteTok).join(" "), args: { args: args.map((t) => resolveValue(t, root)) } });
    if (out.length >= max) break;
  }
  return out;
}

/** Add a note to a description, keeping the example tail last. */
export function addNote(desc: string, note: string): string {
  const at = desc.indexOf(" (example: ");
  return at < 0 ? `${desc}${note}` : `${desc.slice(0, at)}${note}${desc.slice(at)}`;
}
