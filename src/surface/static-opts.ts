import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { addFlags, childEnv, flagPropertyName, globalFlags, parseHelpText, type CrawlNode, type ParsedCliFlag, type ParsedHelp } from "../adapters/cli-crawler.js";
import { PY_HELPER } from "./static-py.js";
import { promptCause } from "./handrolled.js";

/**
 * Command-line options read from source text, never by running anything.
 * argparse/optparse/click/typer/docopt (Python syntax tree, `python3 -I`, parse only), commander/yargs/parseArgs (JS), flag/pflag/cobra (Go),
 * clap derive (Rust), getopts/case/usage blocks (shell). The result feeds the same tool builder as a crawled `--help`.
 */
export type StaticCmd = { name?: string; summary?: string; flags: ParsedCliFlag[]; positionals: ParsedCliFlag[]; subs: StaticCmd[]; /** Its options are not the subcommands' (cobra copies the persistent ones itself). */ local?: boolean };

// ---------- small text helpers ----------

function skipStr(t: string, i: number): number {
  const q = t[i];
  for (let j = i + 1; j < t.length; j++) {
    if (t[j] === "\\") {
      j++;
      continue;
    }
    if (t[j] === q) return j;
    if (q !== "`" && t[j] === "\n") return j;
  }
  return t.length;
}

/** Index of the bracket that closes the one at `open`, skipping strings and comments; -1 when it never closes. */
export function closeIdx(t: string, open: number): number {
  const o = t[open];
  const c = o === "(" ? ")" : o === "{" ? "}" : "]";
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    const ch = t[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStr(t, i);
      continue;
    }
    if (ch === "/" && t[i + 1] === "/") {
      const e = t.indexOf("\n", i);
      if (e < 0) return -1;
      i = e;
      continue;
    }
    if (ch === "/" && t[i + 1] === "*") {
      const e = t.indexOf("*/", i + 2);
      if (e < 0) return -1;
      i = e + 1;
      continue;
    }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i;
  }
  return -1;
}

/** Split on commas that are not inside brackets or strings. */
export function splitTop(s: string, angle = false): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStr(s, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{" || (angle && ch === "<")) depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || (angle && ch === ">" && s[i - 1] !== "-")) depth--;
    else if (ch === "," && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}

const unescape = (s: string) => s.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, " ").replace(/\\t/g, " ");

/** A single string literal, or several joined with `+`. */
export function strLit(expr: string | undefined): string | undefined {
  if (expr === undefined) return undefined;
  const parts = expr.trim().split(/\s*\+\s*(?=["'`])/);
  const out: string[] = [];
  for (const p of parts) {
    const m = /^(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(p.trim());
    if (!m) return undefined;
    out.push(unescape(m[2]));
  }
  return out.join("");
}

/** A literal default: a string, a number or a boolean, as text. */
function scalar(expr: string | undefined): string | undefined {
  if (expr === undefined) return undefined;
  const s = strLit(expr);
  if (s !== undefined) return s;
  const t = expr.trim();
  return /^(-?\d+(\.\d+)?|true|false)$/.test(t) ? t : undefined;
}

function strArray(expr: string | undefined): string[] | undefined {
  const m = /^\s*\[([\s\S]*)\]\s*$/.exec(expr ?? "");
  if (!m) return undefined;
  const items = splitTop(m[1]).map(strLit);
  return items.length && items.every((x): x is string => x !== undefined) ? items : undefined;
}

function objEntries(obj: string): Map<string, string> {
  const m = new Map<string, string>();
  const inner = obj.trim().replace(/^\{/, "").replace(/\}$/, "");
  for (const part of splitTop(inner)) {
    const k = /^(?:"([^"]+)"|'([^']+)'|([\w$]+))\s*:\s*([\s\S]*)$/.exec(part);
    if (k) m.set(k[1] ?? k[2] ?? k[3], k[4].trim());
  }
  return m;
}

const kebab = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();

function mkFlag(f: { long?: string; short?: string; takesValue: boolean; description?: string; def?: string; choices?: string[]; required?: boolean }): ParsedCliFlag {
  const long = f.long?.replace(/^--/, "");
  const desc = [f.description?.trim(), f.required ? "(required)" : ""].filter(Boolean).join(" ") || undefined;
  return {
    name: flagPropertyName(long ? `--${long}` : undefined, f.short),
    long,
    short: f.short,
    takesValue: f.takesValue,
    description: desc,
    defaultValue: f.def,
    enumValues: f.choices?.length ? f.choices : undefined,
  };
}

function mkPositional(label: string, optional: boolean, description?: string, choices?: string[], def?: string): ParsedCliFlag {
  return { name: flagPropertyName(undefined, undefined, label), takesValue: true, positional: true, optional, description: description ?? `Positional: ${label}`, enumValues: choices?.length ? choices : undefined, defaultValue: def };
}

/** `<file> [count...]` tokens of a usage string. */
function usageTokens(usage: string): ParsedCliFlag[] {
  const out: ParsedCliFlag[] = [];
  for (const m of usage.matchAll(/<([\w.-]+?)(?:\.\.\.)?>|\[([\w.-]+?)(?:\.\.\.)?\]/g)) {
    const label = m[1] ?? m[2];
    if (/^(options?|flags?|opts|args)$/i.test(label) || out.some((x) => x.name === flagPropertyName(undefined, undefined, label))) continue;
    out.push(mkPositional(label, m[2] !== undefined));
  }
  return out;
}

const isEmpty = (c: StaticCmd) => !c.flags.length && !c.positionals.length && !c.subs.length;
const dropHelp = (fl: ParsedCliFlag[]) => fl.filter((f) => f.name !== "help" && f.name !== "h" && !(f.short === "h" && !f.long && !f.takesValue));

// ---------- Python ----------

let pythonOk: boolean | undefined;

type PyFlag = { long?: string | null; short?: string | null; takesValue: boolean; description?: string | null; default?: string | number | boolean | null; choices?: string[] | null; required?: boolean };
type PyPos = { name: string; optional: boolean; description?: string | null; choices?: string[] | null; default?: string | number | boolean | null };
type PyCmd = { name?: string | null; summary?: string | null; flags: PyFlag[]; positionals: PyPos[]; subs: PyCmd[] };

function fromPy(c: PyCmd): StaticCmd {
  return {
    name: c.name ?? undefined,
    summary: c.summary ?? undefined,
    flags: dropHelp(c.flags.map((f) => mkFlag({ long: f.long ?? undefined, short: f.short ?? undefined, takesValue: f.takesValue, description: f.description ?? undefined, def: f.default === null || f.default === undefined ? undefined : String(f.default), choices: f.choices ?? undefined, required: f.required }))),
    positionals: c.positionals.map((p) => mkPositional(p.name, p.optional, p.description ?? undefined, p.choices ?? undefined, p.default === null || p.default === undefined ? undefined : String(p.default))),
    subs: c.subs.filter((s) => s.name).map(fromPy),
  };
}

/** Python: the options come from the syntax tree. The file is parsed, never imported or run. */
export function pythonOptions(text: string): StaticCmd | undefined {
  if (pythonOk === false) return undefined;
  if (!/argparse|optparse|click|typer|docopt/.test(text)) return undefined;
  const r = spawnSync("python3", ["-I", "-c", PY_HELPER], { input: text, encoding: "utf8", timeout: 8000, env: childEnv(), maxBuffer: 4_000_000 });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ENOENT") pythonOk = false;
    return undefined;
  }
  if (r.status !== 0) return undefined;
  let j: { kind: string; root?: PyCmd; help?: string; doc?: string } | null;
  try {
    j = JSON.parse(r.stdout) as typeof j;
  } catch {
    return undefined;
  }
  if (!j) return undefined;
  if (j.kind === "docopt" && j.help) return fromHelpText(j.help);
  if (!j.root) return undefined;
  const c = fromPy(j.root);
  c.summary = c.summary ?? j.doc ?? undefined;
  return isEmpty(c) ? undefined : c;
}

function fromHelpText(help: string): StaticCmd | undefined {
  const p: ParsedHelp = parseHelpText(help);
  const c: StaticCmd = { summary: p.summary, flags: dropHelp(p.flags), positionals: p.positionals, subs: [] };
  return isEmpty(c) ? undefined : c;
}

// ---------- JavaScript: commander, yargs, util.parseArgs ----------

function commanderFlag(spec: string, desc?: string, def?: string): ParsedCliFlag | undefined {
  const short = /(?:^|[\s,|])-([A-Za-z])(?![\w-])/.exec(spec)?.[1];
  const long = /--([A-Za-z][\w-]*)/.exec(spec)?.[1];
  if (!long && !short) return undefined;
  return mkFlag({ long, short, takesValue: /[<[]/.test(spec), description: desc, def });
}

function commanderOptions(text: string): StaticCmd | undefined {
  if (!/commander|new Command\b/.test(text)) return undefined;
  const root: StaticCmd = { flags: [], positionals: [], subs: [] };
  const vars = new Map<string, StaticCmd>();
  let cur = root;
  const re = /(?:([A-Za-z_$][\w$]*)\s*)?\.\s*(command|option|requiredOption|argument|arguments|description|version|name)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const open = m.index + m[0].length - 1;
    const end = closeIdx(text, open);
    if (end < 0) break;
    const args = splitTop(text.slice(open + 1, end));
    const [recv, method] = [m[1], m[2]];
    if (recv && vars.has(recv)) cur = vars.get(recv)!;
    else if (recv && !["command", "option"].includes(recv)) cur = root;
    if (method === "command") {
      const use = strLit(args[0]);
      if (use === undefined) continue;
      const parent = recv && vars.has(recv) ? vars.get(recv)! : root;
      const sub: StaticCmd = { name: use.split(/\s+/)[0], flags: [], positionals: usageTokens(use.slice(use.split(/\s+/)[0].length)), subs: [] };
      // `.command('x', 'description')` with a second string is an executable subcommand: no options to read.
      if (args[1] && strLit(args[1]) !== undefined) sub.summary = strLit(args[1]);
      parent.subs.push(sub);
      const name = /(?:const|let|var)\s+([\w$]+)\s*=\s*$/.exec(text.slice(Math.max(0, m.index - 120), m.index))?.[1];
      if (name) vars.set(name, sub);
      cur = sub;
      re.lastIndex = open + 1;
      continue;
    }
    if (method === "option" || method === "requiredOption") {
      const spec = strLit(args[0]);
      const f = spec ? commanderFlag(spec, strLit(args[1]), scalar(args[2])) : undefined;
      if (f) {
        if (method === "requiredOption") f.description = `${f.description ?? ""} (required)`.trim();
        cur.flags.push(f);
      }
    } else if (method === "argument") {
      const spec = strLit(args[0]);
      if (spec) cur.positionals.push(...usageTokens(spec).map((p) => ({ ...p, description: strLit(args[1]) ?? p.description })));
    } else if (method === "arguments") {
      const spec = strLit(args[0]);
      if (spec) cur.positionals.push(...usageTokens(spec));
    } else if (method === "description") {
      const d = strLit(args[0]);
      if (d && !cur.summary) cur.summary = d;
    } else if (method === "version" && cur === root) {
      root.flags.push(mkFlag({ long: "version", short: "V", takesValue: false, description: "output the version number" }));
    } else if (method === "name" && cur === root) {
      root.name = strLit(args[0]);
    }
  }
  return isEmpty(root) ? undefined : root;
}

function yargsFlag(name: string, o: Map<string, string>): ParsedCliFlag {
  const aliasRaw = o.get("alias") ?? o.get("aliases");
  const aliases = strArray(aliasRaw) ?? (strLit(aliasRaw) ? [strLit(aliasRaw)!] : []);
  const names = [name, ...aliases];
  const long = names.find((n) => n.length > 1);
  const short = names.find((n) => n.length === 1);
  const type = strLit(o.get("type"));
  const boolean = type === "boolean" || o.get("boolean") === "true" || o.get("count") === "true";
  const required = ["demandOption", "demand", "required"].some((k) => o.get(k) === "true");
  return mkFlag({ long, short, takesValue: !boolean, description: strLit(o.get("describe") ?? o.get("description") ?? o.get("desc")), def: boolean ? undefined : scalar(o.get("default")), choices: strArray(o.get("choices")), required });
}

function yargsOptions(text: string): StaticCmd | undefined {
  if (!/yargs/.test(text)) return undefined;
  const root: StaticCmd = { flags: [], positionals: [], subs: [] };
  const scan = (src: string, into: StaticCmd) => {
    const re = /\.\s*(command|options?|positional|usage)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const open = m.index + m[0].length - 1;
      const end = closeIdx(src, open);
      if (end < 0) break;
      const body = src.slice(open + 1, end);
      const args = splitTop(body);
      if (m[1] === "command") {
        const use = strLit(args[0]);
        if (use === undefined) {
          re.lastIndex = end;
          continue;
        }
        const word = use.split(/\s+/)[0];
        const isDefault = word === "$0" || word === "*";
        const sub: StaticCmd = { name: isDefault ? undefined : word, summary: strLit(args[1]), flags: [], positionals: usageTokens(use.slice(word.length)), subs: [] };
        scan(args.slice(2).join(","), sub);
        if (isDefault) {
          root.positionals.push(...sub.positionals);
          root.flags.push(...sub.flags);
        } else root.subs.push(sub);
        re.lastIndex = end;
        continue;
      }
      if (m[1] === "usage") {
        const u = strLit(args[0]);
        if (u && !into.positionals.length) into.positionals.push(...usageTokens(u.replace(/^\$0\s*/, "")));
      } else if (m[1] === "positional") {
        const n = strLit(args[0]);
        const o = args[1]?.startsWith("{") ? objEntries(args[1]) : new Map<string, string>();
        const p = n ? into.positionals.find((x) => x.name === flagPropertyName(undefined, undefined, n)) : undefined;
        if (n) {
          const d = strLit(o.get("describe") ?? o.get("description"));
          if (p) p.description = d ?? p.description;
          else into.positionals.push(mkPositional(n, o.get("default") !== undefined, d, strArray(o.get("choices")), scalar(o.get("default"))));
        }
      } else if (m[1] === "option" && args[0]?.startsWith("{")) {
        for (const [k, v] of objEntries(args[0])) if (v.startsWith("{")) into.flags.push(yargsFlag(k, objEntries(v)));
      } else if (m[1] === "options") {
        if (args[0]?.startsWith("{")) for (const [k, v] of objEntries(args[0])) if (v.startsWith("{")) into.flags.push(yargsFlag(k, objEntries(v)));
      }
      if (m[1] === "option" && strLit(args[0]) !== undefined) into.flags.push(yargsFlag(strLit(args[0])!, args[1]?.startsWith("{") ? objEntries(args[1]) : new Map()));
      re.lastIndex = end;
    }
  };
  scan(text, root);
  // Options declared in a builder belong to that command; options at the top are global, so every command gets them.
  if (root.subs.length) {
    for (const s of root.subs) s.flags = [...s.flags, ...root.flags.filter((f) => !s.flags.some((x) => x.name === f.name))];
    root.flags = [];
    root.positionals = [];
  }
  root.flags = dropHelp(root.flags).filter((f) => f.name !== "version");
  for (const s of root.subs) s.flags = dropHelp(s.flags).filter((f) => f.name !== "version");
  return isEmpty(root) ? undefined : root;
}

function parseArgsOptions(text: string): StaticCmd | undefined {
  const m = /\bparseArgs\s*\(/.exec(text);
  if (!m) return undefined;
  const open = m.index + m[0].length - 1;
  const end = closeIdx(text, open);
  if (end < 0) return undefined;
  const cfg = objEntries(text.slice(open + 1, end).trim());
  const opts = cfg.get("options");
  if (!opts?.startsWith("{")) return undefined;
  const flags: ParsedCliFlag[] = [];
  for (const [name, v] of objEntries(opts)) {
    const o = v.startsWith("{") ? objEntries(v) : new Map<string, string>();
    const boolean = strLit(o.get("type")) === "boolean";
    const short = strLit(o.get("short"));
    flags.push(mkFlag({ long: name.length > 1 ? name : undefined, short: short ?? (name.length === 1 ? name : undefined), takesValue: !boolean, def: boolean ? undefined : scalar(o.get("default")) }));
  }
  const c: StaticCmd = { flags: dropHelp(flags), positionals: cfg.get("allowPositionals") === "true" ? [mkPositional("args", true, "Positional arguments")] : [], subs: [] };
  return isEmpty(c) ? undefined : c;
}

export function jsOptions(text: string): StaticCmd | undefined {
  return commanderOptions(text) ?? yargsOptions(text) ?? parseArgsOptions(text);
}

// ---------- Go: flag, pflag, cobra ----------

const GO_TYPES = "String|Int|Int8|Int16|Int32|Int64|Uint|Uint8|Uint16|Uint32|Uint64|Float32|Float64|Bool|Duration|Count|StringSlice|StringArray|IntSlice|StringToString";

type GoFlag = { f: ParsedCliFlag; persistent: boolean };

function goFlagCall(type: string, isVar: boolean, isP: boolean, args: string[]): ParsedCliFlag | undefined {
  const a = isVar ? args.slice(1) : args;
  const name = strLit(a[0]);
  if (!name) return undefined;
  const short = isP ? strLit(a[1]) : undefined;
  const rest = isP ? a.slice(2) : a.slice(1);
  const boolean = type === "Bool" || type === "Count";
  return mkFlag({ long: name.length > 1 ? name : undefined, short: short || (name.length === 1 ? name : undefined), takesValue: !boolean, def: boolean ? undefined : scalar(rest[0]), description: strLit(rest[boolean ? 1 : 1]) ?? strLit(rest[rest.length - 1]) });
}

function cobraUse(use: string): { name: string; positionals: ParsedCliFlag[] } {
  const name = use.trim().split(/\s+/)[0];
  return { name, positionals: usageTokens(use.trim().slice(name.length)) };
}

export function goOptions(text: string): StaticCmd | undefined {
  const cmds = new Map<string, { cmd: StaticCmd; persistent: ParsedCliFlag[] }>();
  const parentOf = new Map<string, string>();
  const anon: { cmd: StaticCmd; parent?: string }[] = [];
  // &cobra.Command{Use: "...", Short: "..."}
  const cre = /(?:([\w]+)\s*(?::=|=)\s*)?&cobra\.Command\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = cre.exec(text))) {
    const open = m.index + m[0].length - 1;
    const end = closeIdx(text, open);
    if (end < 0) break;
    const body = text.slice(open, end + 1);
    const field = (k: string) => strLit(new RegExp(`\\b${k}\\s*:\\s*((?:["\`](?:\\\\.|[^"\`\\\\])*["\`]\\s*\\+?\\s*)+)`).exec(body)?.[1]?.trim().replace(/\+\s*$/, ""));
    const use = field("Use");
    if (!use) continue;
    const u = cobraUse(use);
    const cmd: StaticCmd = { name: u.name, summary: field("Short") ?? field("Long"), flags: [], positionals: u.positionals, subs: [] };
    if (m[1]) cmds.set(m[1], { cmd, persistent: [] });
    else anon.push({ cmd, parent: /(\w+)\.AddCommand\([^)]*$/.exec(text.slice(Math.max(0, m.index - 200), m.index))?.[1] });
    cre.lastIndex = end;
  }
  const hasCobra = cmds.size > 0 || anon.length > 0;
  const flagSets = new Map<string, string | undefined>();
  // fs := flag.NewFlagSet("name", ...)  /  f := cmd.Flags()
  for (const x of text.matchAll(/(\w+)\s*:?=\s*flag\.NewFlagSet\(\s*"([^"]*)"/g)) flagSets.set(x[1], x[2]);
  const alias = new Map<string, { v: string; persistent: boolean }>();
  for (const x of text.matchAll(/(\w+)\s*:?=\s*(\w+)\.(Persistent)?Flags\(\)/g)) alias.set(x[1], { v: x[2], persistent: Boolean(x[3]) });
  const root: StaticCmd = { flags: [], positionals: [], subs: [] };
  const setFlags = new Map<string, StaticCmd>();
  const fre = new RegExp(`\\b([\\w.]+(?:\\.(?:Persistent)?Flags\\(\\))?)\\.(${GO_TYPES})(Var)?(P)?\\(`, "g");
  let argIdx = -1;
  let usesArgs = false;
  while ((m = fre.exec(text))) {
    const open = m.index + m[0].length - 1;
    const end = closeIdx(text, open);
    if (end < 0) break;
    const recv = m[1];
    const f = goFlagCall(m[2], Boolean(m[3]), Boolean(m[4]), splitTop(text.slice(open + 1, end)));
    if (!f) continue;
    let target: StaticCmd | undefined;
    let persistent = false;
    const viaCall = /^(\w+)\.(Persistent)?Flags\(\)$/.exec(recv);
    if (recv === "flag" || recv === "pflag") target = root;
    else if (viaCall) {
      target = cmds.get(viaCall[1])?.cmd;
      persistent = Boolean(viaCall[2]);
      if (target) cmds.get(viaCall[1])!.persistent.push(...(persistent ? [f] : []));
    } else if (alias.has(recv)) {
      const a = alias.get(recv)!;
      target = cmds.get(a.v)?.cmd;
      persistent = a.persistent;
      if (target && persistent) cmds.get(a.v)!.persistent.push(f);
    } else if (flagSets.has(recv)) {
      const n = flagSets.get(recv);
      if (!setFlags.has(recv)) setFlags.set(recv, { name: n || undefined, flags: [], positionals: [], subs: [] });
      target = setFlags.get(recv);
    }
    target?.flags.push(f);
  }
  for (const a of text.matchAll(/\bflag\.Arg\(\s*(\d+)\s*\)/g)) argIdx = Math.max(argIdx, Number(a[1]));
  usesArgs = /\bflag\.(Args|NArg)\(\)/.test(text);
  if (argIdx >= 0) for (let i = 0; i <= argIdx && i < 6; i++) root.positionals.push(mkPositional(`arg${i + 1}`, true));
  else if (usesArgs) root.positionals.push(mkPositional("args", true, "Positional arguments"));

  if (hasCobra) {
    for (const x of text.matchAll(/(\w+)\.AddCommand\(([^)]*)\)/g)) {
      for (const child of x[2].split(",").map((s) => s.trim())) if (cmds.has(child)) parentOf.set(child, x[1]);
    }
    for (const a of anon) if (a.parent && cmds.has(a.parent)) cmds.get(a.parent)!.cmd.subs.push(a.cmd);
    for (const [v, p] of parentOf) if (cmds.has(p)) cmds.get(p)!.cmd.subs.push(cmds.get(v)!.cmd);
    const tops = [...cmds.entries()].filter(([v]) => !parentOf.has(v));
    const rootEntry = tops.find(([v]) => /^(root|rootCmd|rootCommand|cmd|app)$/i.test(v)) ?? tops.sort((a, b) => b[1].cmd.subs.length - a[1].cmd.subs.length)[0];
    if (rootEntry) {
      const walk = (c: StaticCmd, inheritFlags: ParsedCliFlag[]) => {
        const entry = [...cmds.values()].find((e) => e.cmd === c);
        const own = entry?.persistent ?? [];
        const all = [...inheritFlags, ...own].filter((f, i, a) => a.findIndex((y) => y.name === f.name) === i);
        c.flags = [...c.flags, ...inheritFlags.filter((f) => !c.flags.some((x) => x.name === f.name))];
        c.local = true;
        for (const s of c.subs) walk(s, all);
      };
      walk(rootEntry[1].cmd, []);
      const rc = rootEntry[1].cmd;
      rc.flags = dropHelp(rc.flags);
      return isEmpty(rc) ? undefined : rc;
    }
  }
  if (setFlags.size >= 1 && !root.flags.length) {
    const subs = [...setFlags.values()].filter((s) => s.name && s.flags.length);
    if (subs.length) return { flags: [], positionals: [], subs: subs.map((s) => ({ ...s, flags: dropHelp(s.flags) })) };
  }
  root.flags = dropHelp(root.flags);
  return isEmpty(root) ? undefined : root;
}

// ---------- Rust: clap derive ----------

type RsField = { name: string; type: string; attrs: string; doc: string };
type RsItem = { kind: "struct" | "enum"; name: string; derives: string; attrs: string; doc: string; fields: RsField[]; variants: { name: string; attrs: string; doc: string; fields: RsField[]; tuple?: string }[] };

const attrArg = (attrs: string, key: string): string | undefined => {
  const m = new RegExp(`\\b${key}\\s*=\\s*("(?:\\\\.|[^"\\\\])*"|'[^']*'|[^,)\\s]+)`).exec(attrs);
  return m ? (strLit(m[1]) ?? m[1].replace(/^'|'$/g, "")) : undefined;
};
const attrHas = (attrs: string, key: string) => new RegExp(`(?:^|[(,\\s])${key}\\s*(?:[,)=]|$)`).test(attrs);

function rsFields(body: string): RsField[] {
  const out: RsField[] = [];
  let attrs = "";
  let doc = "";
  let i = 0;
  while (i < body.length) {
    const rest = body.slice(i);
    const ws = /^\s+/.exec(rest);
    if (ws) {
      i += ws[0].length;
      continue;
    }
    if (rest.startsWith("///")) {
      const e = rest.indexOf("\n");
      doc += `${rest.slice(3, e < 0 ? undefined : e).trim()} `;
      i += e < 0 ? rest.length : e + 1;
      continue;
    }
    if (rest.startsWith("//")) {
      const e = rest.indexOf("\n");
      i += e < 0 ? rest.length : e + 1;
      continue;
    }
    if (rest.startsWith("#[")) {
      const e = closeIdx(body, i + 1);
      if (e < 0) break;
      attrs += ` ${body.slice(i + 2, e)}`;
      i = e + 1;
      continue;
    }
    const f = /^(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_]\w*)\s*:\s*/.exec(rest);
    if (!f) {
      const e = rest.indexOf("\n");
      i += e < 0 ? rest.length : e + 1;
      continue;
    }
    let j = i + f[0].length;
    let depth = 0;
    for (; j < body.length; j++) {
      const ch = body[j];
      if (ch === "<" || ch === "(" || ch === "[") depth++;
      else if ((ch === ">" && body[j - 1] !== "-") || ch === ")" || ch === "]") depth--;
      else if (ch === "," && depth === 0) break;
    }
    out.push({ name: f[1], type: body.slice(i + f[0].length, j).trim(), attrs, doc: doc.trim() });
    attrs = "";
    doc = "";
    i = j + 1;
  }
  return out;
}

function rsItems(text: string): Map<string, RsItem> {
  const items = new Map<string, RsItem>();
  const re = /((?:[ \t]*(?:\/\/\/[^\n]*|#\[[^\n]*\])\n)*)[ \t]*(?:pub(?:\([^)]*\))?\s+)?(struct|enum)\s+(\w+)[^{;(]*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const open = m.index + m[0].length - 1;
    const end = closeIdx(text, open);
    if (end < 0) break;
    const head = m[1];
    const derives = [...head.matchAll(/derive\(([^)]*)\)/g)].map((d) => d[1]).join(",");
    const attrs = [...head.matchAll(/#\[(?:command|clap)\(([^\]]*)\)\]/g)].map((d) => d[1]).join(" ");
    const doc = [...head.matchAll(/\/\/\/\s?([^\n]*)/g)].map((d) => d[1].trim()).join(" ");
    const body = text.slice(open + 1, end);
    const item: RsItem = { kind: m[2] as "struct" | "enum", name: m[3], derives, attrs, doc, fields: [], variants: [] };
    if (item.kind === "struct") item.fields = rsFields(body);
    else {
      // Variants: [attrs] Name, Name(Type), Name { fields }
      let i = 0;
      let vattrs = "";
      let vdoc = "";
      while (i < body.length) {
        const rest = body.slice(i);
        const ws = /^\s+/.exec(rest);
        if (ws) {
          i += ws[0].length;
          continue;
        }
        if (rest.startsWith("///")) {
          const e = rest.indexOf("\n");
          vdoc += `${rest.slice(3, e < 0 ? undefined : e).trim()} `;
          i += e < 0 ? rest.length : e + 1;
          continue;
        }
        if (rest.startsWith("//")) {
          const e = rest.indexOf("\n");
          i += e < 0 ? rest.length : e + 1;
          continue;
        }
        if (rest.startsWith("#[")) {
          const e = closeIdx(body, i + 1);
          if (e < 0) break;
          vattrs += ` ${body.slice(i + 2, e)}`;
          i = e + 1;
          continue;
        }
        const v = /^([A-Z]\w*)\s*/.exec(rest);
        if (!v) break;
        i += v[0].length;
        const variant: RsItem["variants"][number] = { name: v[1], attrs: vattrs, doc: vdoc.trim(), fields: [] };
        if (body[i] === "{") {
          const e = closeIdx(body, i);
          if (e < 0) break;
          variant.fields = rsFields(body.slice(i + 1, e));
          i = e + 1;
        } else if (body[i] === "(") {
          const e = closeIdx(body, i);
          if (e < 0) break;
          variant.tuple = body.slice(i + 1, e).trim();
          i = e + 1;
        }
        const comma = body.indexOf(",", i);
        i = comma < 0 ? body.length : comma + 1;
        item.variants.push(variant);
        vattrs = "";
        vdoc = "";
      }
    }
    items.set(item.name, item);
    re.lastIndex = end;
  }
  return items;
}

export function rustOptions(text: string): StaticCmd | undefined {
  if (!/clap|derive\([^)]*\bParser\b/.test(text)) return undefined;
  const items = rsItems(text);
  const enums = new Map<string, string[]>();
  for (const it of items.values()) if (it.kind === "enum" && /ValueEnum/.test(it.derives)) enums.set(it.name, it.variants.map((v) => attrArg(v.attrs, "name") ?? kebab(v.name)));
  const fieldsOf = (fields: RsField[], seen: Set<string>): { flags: ParsedCliFlag[]; positionals: ParsedCliFlag[]; subs: StaticCmd[] } => {
    const flags: ParsedCliFlag[] = [];
    const positionals: ParsedCliFlag[] = [];
    const subs: StaticCmd[] = [];
    for (const f of fields) {
      const a = f.attrs;
      if (attrHas(a, "skip") || attrHas(a, "hide") && /hide\s*=\s*true/.test(a)) continue;
      const inner = /^(?:Option|Vec)<(.*)>$/.exec(f.type)?.[1] ?? f.type;
      const typeName = inner.replace(/^&?(?:std::)?(?:path::)?/, "").replace(/<.*$/, "");
      if (attrHas(a, "subcommand")) {
        const e = items.get(typeName);
        if (e) subs.push(...enumSubs(e, seen));
        continue;
      }
      if (attrHas(a, "flatten")) {
        const s = items.get(typeName);
        if (s && !seen.has(s.name)) {
          const r = fieldsOf(s.fields, new Set([...seen, s.name]));
          flags.push(...r.flags);
          positionals.push(...r.positionals);
          subs.push(...r.subs);
        }
        continue;
      }
      const optional = f.type.startsWith("Option<") || f.type.startsWith("Vec<") || /\bdefault_value(_t)?\b/.test(a);
      const description = attrArg(a, "help") ?? (f.doc || undefined);
      const def = attrArg(a, "default_value") ?? attrArg(a, "default_value_t");
      const choices = enums.get(typeName) ?? (/value_parser\s*=\s*\[/.test(a) ? strArray(/value_parser\s*=\s*(\[[^\]]*\])/.exec(a)?.[1]) : undefined);
      const hasLong = attrHas(a, "long");
      const hasShort = attrHas(a, "short");
      if (hasLong || hasShort) {
        const long = hasLong ? (attrArg(a, "long") ?? kebab(f.name)) : undefined;
        const short = hasShort ? (attrArg(a, "short") ?? f.name[0]) : undefined;
        const boolean = f.type === "bool" || /ArgAction::(SetTrue|SetFalse|Count)/.test(a);
        flags.push(mkFlag({ long, short, takesValue: !boolean, description, def: boolean ? undefined : def, choices, required: !optional && !boolean }));
      } else positionals.push(mkPositional(attrArg(a, "value_name") ?? f.name, optional, description, choices, def));
    }
    return { flags: dropHelp(flags), positionals, subs };
  };
  const enumSubs = (e: RsItem, seen: Set<string>): StaticCmd[] => {
    if (seen.has(e.name)) return [];
    const out: StaticCmd[] = [];
    for (const v of e.variants) {
      if (attrHas(v.attrs, "skip")) continue;
      const tupleItem = v.tuple ? items.get(v.tuple.replace(/^Box<(.*)>$/, "$1").trim()) : undefined;
      const fields = v.fields.length ? v.fields : tupleItem?.fields ?? [];
      const r = fieldsOf(fields, new Set([...seen, e.name]));
      out.push({ name: attrArg(v.attrs, "name") ?? kebab(v.name), summary: attrArg(v.attrs, "about") ?? (v.doc || attrArg(tupleItem?.attrs ?? "", "about") || tupleItem?.doc || undefined), flags: r.flags, positionals: r.positionals, subs: r.subs });
    }
    return out;
  };
  const root = [...items.values()].find((i) => i.kind === "struct" && /\bParser\b/.test(i.derives));
  if (!root) return undefined;
  const r = fieldsOf(root.fields, new Set([root.name]));
  const c: StaticCmd = { name: attrArg(root.attrs, "name"), summary: attrArg(root.attrs, "about") ?? (root.doc || undefined), flags: r.flags, positionals: r.positionals, subs: r.subs };
  if (/\bversion\b/.test(root.attrs) && !c.flags.some((f) => f.name === "version")) c.flags.push(mkFlag({ long: "version", takesValue: false, description: "Print version" }));
  return isEmpty(c) ? undefined : c;
}

// ---------- Shell: getopts, case "$1", usage blocks ----------

const USAGE_FN = /^\s*(?:function\s+)?(usage|help|show_help|print_usage|print_help|display_help|show_usage|usage_\w*|help_\w*)\s*(?:\(\))?\s*\{/gm;

/** Text a script prints for -h: heredocs and echo/printf lines inside its usage function, and a header comment that says Usage. */
function shellUsageText(text: string, scriptName: string): string {
  const parts: string[] = [];
  const heredocs = (s: string) => {
    for (const h of s.matchAll(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n\s*\2\b/g)) parts.push(h[3]);
  };
  USAGE_FN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = USAGE_FN.exec(text))) {
    // `usage(){ echo "..."; exit 1; }` closes on its own line; a long one closes at the next line that starts with a brace.
    const open = m.index + m[0].length - 1;
    let end = closeIdx(text, open);
    if (end < 0 || end - open > 8000) end = text.indexOf("\n}", m.index);
    const body = text.slice(open + 1, end < 0 ? undefined : end);
    heredocs(body);
    for (const e of body.matchAll(/^\s*(?:echo(?:\s+-e)?|printf)\s+(?:'([^'\n]*)'|"((?:[^"\\\n]|\\.)*)")/gm)) parts.push((e[1] ?? e[2]).replace(/\\n/g, "\n").replace(/\\t/g, "  ").replace(/\\(["$`\\])/g, "$1"));
  }
  if (!parts.length) {
    heredocs(text);
    // A banner printed at start is not usage.
    for (let i = parts.length - 1; i >= 0; i--) if (!/\busage\s*:|^\s*-{1,2}[A-Za-z]/im.test(parts[i])) parts.splice(i, 1);
  }
  const header: string[] = [];
  for (const l of text.split(/\r?\n/).slice(0, 60)) {
    if (/^#!/.test(l)) continue;
    if (/^\s*#/.test(l)) header.push(l.replace(/^\s*#+\s?/, ""));
    else if (header.length && l.trim() === "") continue;
    else if (header.length) break;
  }
  if (header.some((l) => /usage:/i.test(l))) parts.push(header.join("\n"));
  return parts.join("\n").replace(/\$\{?(?:0|SCRIPT_NAME|PROGNAME|script_name)\}?|\$\(basename[^)]*\)|\$\{0##\*\/\}/g, scriptName);
}

/** `-x   description` lines that name no long option. */
function shortDescription(usage: string, letter: string): string | undefined {
  const m = new RegExp(`^\\s*-${letter}\\b(?:[ ,]+(?:<[^>]+>|\\[[^\\]]+\\]|[A-Z][A-Z0-9_]*))?\\s{1,}(.*\\S)\\s*$`, "m").exec(usage);
  return m?.[1];
}

/** Positional arguments a script documents without a usage block: `#$1 : URL to fetch` header lines, a `USAGE: name A B` message, a `$# -ne 2` check. */
function shellPositionals(text: string, scriptName: string, hasFlags: boolean): ParsedCliFlag[] {
  const out: ParsedCliFlag[] = [];
  const docs = new Map<number, string>();
  for (const l of text.split(/\r?\n/).slice(0, 40)) {
    const m = /^\s*#+\s*\$\{?([1-9])\}?\s*(?:[:=-]|is\b)\s*(.+)$/.exec(l);
    if (m) docs.set(Number(m[1]), m[2].trim());
  }
  const esc = scriptName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const usage = new RegExp(`\\busage\\b\\s*:?\\s*(?:\\\\e\\[[0-9;]*m)?\\s*(?:\\S*/)?${esc}\\s+([^\\n"']*)`, "i").exec(text)?.[1];
  const named: { label: string; optional: boolean }[] = [];
  if (usage) {
    const cleaned = usage.replace(/\\e\[[0-9;]*m/g, " ").replace(/\[-[^\]]*\]/g, " ").replace(/(?:^|\s)--?[\w-]+(?:[ =](?:<[^>]+>|[A-Z][A-Z0-9_]*))?/g, " ");
    for (const m of cleaned.matchAll(/<([\w.-]+?)(?:\.\.\.)?>|\[([\w.-]+?)(?:\.\.\.)?\]|(?:^|\s)([A-Z][A-Z0-9_]*(?:-[A-Z0-9_]+)*)(?=\s|$)/g)) named.push({ label: m[1] ?? m[2] ?? m[3], optional: m[2] !== undefined });
  }
  const count = hasFlags ? 0 : Number(/\[\s*\$#\s*-(?:ne|lt|eq)\s*([1-9])\s*\]/.exec(text)?.[1] ?? 0);
  const n = Math.max(named.length, docs.size ? Math.max(...docs.keys()) : 0, count);
  for (let i = 1; i <= Math.min(n, 6); i++) {
    const label = named[i - 1]?.label ?? `arg${i}`;
    out.push(mkPositional(label, named[i - 1]?.optional ?? i > count, docs.get(i)));
  }
  return out;
}

export function shellOptions(text: string, scriptName: string): StaticCmd | undefined {
  const usage = shellUsageText(text, scriptName);
  const parsed = usage ? parseHelpText(usage) : undefined;
  const flags: ParsedCliFlag[] = [...(parsed?.flags ?? [])];
  const have = (n: string) => flags.some((f) => f.name === n || f.short === n);
  // getopts "ab:c"
  for (const g of text.matchAll(/\bgetopts\s+(["'])([^"']+)\1/g)) {
    const spec = g[2].replace(/^:/, "");
    for (let i = 0; i < spec.length; i++) {
      const c = spec[i];
      if (!/[A-Za-z0-9]/.test(c)) continue;
      const takes = spec[i + 1] === ":";
      if (!have(c)) flags.push(mkFlag({ short: c, takesValue: takes, description: shortDescription(usage, c) }));
      else {
        const f = flags.find((x) => x.name === c || x.short === c)!;
        f.takesValue = f.takesValue || takes;
      }
    }
  }
  // case "$1" in -f|--file) ... ;; start|stop) ... ;;
  const subs: StaticCmd[] = [];
  for (const cs of text.matchAll(/\bcase\s+("?\$\{?([\w#@*]+)[^"\s]*"?)\s+in\b/g)) {
    const start = cs.index! + cs[0].length;
    const end = text.indexOf("esac", start);
    const body = text.slice(start, end < 0 ? undefined : end);
    const arms = body.split(/;;\s*|;&\s*/);
    const subject = cs[2];
    for (const arm of arms) {
      const m = /^\s*(?:#[^\n]*\n\s*)*\(?\s*([^\n)]*?)\s*\)\s*([\s\S]*)$/.exec(arm);
      if (!m) continue;
      const comment = /(?:^|\n)\s*#\s*([^\n]+)\n\s*\(?[^\n)]*\)/.exec(`\n${arm}`)?.[1];
      const pats = m[1].split("|").map((p) => p.trim().replace(/^["']|["']$/g, ""));
      const armBody = m[2];
      const optPats = pats.map((p) => /^(--[A-Za-z][\w-]*|-[A-Za-z0-9])(=\*)?$/.exec(p)).filter((o): o is RegExpExecArray => Boolean(o));
      if (optPats.length) {
        const long = optPats.find((o) => o[1].startsWith("--"))?.[1].slice(2);
        const short = optPats.find((o) => !o[1].startsWith("--"))?.[1].slice(1);
        const takes = optPats.some((o) => o[2]) || /shift\s+2|\$\{?2\}?|\$OPTARG|\$\{OPTARG\}/.test(armBody) || /=\$\{[\w]+#[^}]*=\}/.test(armBody);
        const dup = flags.find((f) => (long && f.long === long) || (short && f.short === short));
        if (dup) {
          if (takes) dup.takesValue = true;
          if (long && !dup.long) dup.long = long;
          if (short && !dup.short) dup.short = short;
        } else if (!(long === "help" || (short === "h" && !long))) flags.push(mkFlag({ long, short, takesValue: takes, description: long ? undefined : short ? shortDescription(usage, short) : undefined }));
        continue;
      }
      for (const p of pats) {
        if (/^[a-z][\w-]*$/.test(p) && /^[1@]$|^(cmd|command|action|subcommand|sub|mode|op|operation|verb)$/i.test(subject) && !/^(help|h)$/.test(p)) {
          const desc = new RegExp(`^\\s{1,}${p}\\b[ :\\t-]{1,}(.*\\S)`, "m").exec(usage)?.[1] ?? comment;
          if (!subs.some((s) => s.name === p)) subs.push({ name: p, summary: desc, flags: [], positionals: [], subs: [] });
        }
      }
    }
  }
  // Options a script tests for by hand: `FLAG="--git-dir="`, `[[ $arg == --no-redirects ]]`, in a loop over "$@".
  if (/\bfor\s+\w+\s+in\s+(?:"?\$\{?[@*]\}?"?|\$\{?\w*(?:ARGS|args)\w*\}?)|\bwhile\b[^\n]*\$#|"\$@"/.test(text)) {
    const lits = [...text.matchAll(/\b[A-Za-z_]\w*=["'](--[A-Za-z][\w-]*)(=?)["']/g), ...text.matchAll(/\[\[?\s*"?\$\{?\w+\}?"?\s*==?\s*"?(--[A-Za-z][\w-]*)(=?)\*?"?\s*\]/g)];
    for (const l of lits) {
      const long = l[1].slice(2);
      if (long === "help" || flags.some((f) => f.long === long)) continue;
      flags.push(mkFlag({ long, takesValue: l[2] === "=" }));
    }
  }
  const root: StaticCmd = { summary: parsed?.summary, flags: dropHelp(flags), positionals: parsed?.positionals ?? [], subs };
  if (!root.positionals.length && !subs.length) root.positionals = shellPositionals(text, scriptName, root.flags.length > 0);
  // A lone `$1` the usage text names: `Usage: script.sh <file>`.
  if (!root.positionals.length && usage) {
    const u = /usage:\s*\S+\s+([^\n]*)/i.exec(usage)?.[1];
    if (u) root.positionals = usageTokens(u.replace(/\[-[^\]]*\]/g, ""));
  }
  return isEmpty(root) ? undefined : root;
}

// ---------- dispatch ----------

const SHELL_EXT = new Set([".sh", ".bash", ".zsh"]);

/** Options of one source file, from its text alone. Undefined when nothing could be read from it. */
export function staticOptions(file: string, text: string): StaticCmd | undefined {
  const ext = extname(file).toLowerCase();
  try {
    if (ext === ".py") return pythonOptions(text);
    if ([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].includes(ext)) return jsOptions(text);
    if (ext === ".go") return goOptions(text);
    if (ext === ".rs") return rustOptions(text);
    if (SHELL_EXT.has(ext) || (!ext && /^#!.*\b(ba|z|da)?sh\b/.test(text))) return shellOptions(text, basename(file));
    if (!ext && /^#!.*\bpython3?\b/.test(text)) return pythonOptions(text);
    if (!ext && /^#!.*\bnode\b/.test(text)) return jsOptions(text);
  } catch {
    return undefined;
  }
  return undefined;
}

const SRC_SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "target", "vendor", "__pycache__", "tests", "test", "testdata", "fixtures", "examples", "example", "docs", "e2e", "bench", "benches", "benchmarks"]);
const TEST_FILE = /(^test_|_test\.|\.test\.|\.spec\.|conftest)/;

export function sources(dir: string, exts: string[], depth: number, cap: number): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  let bytes = 0;
  const walk = (d: string, level: number) => {
    let entries: string[];
    try {
      entries = readdirSync(d).sort();
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= cap || bytes > 1_500_000 || e.startsWith(".") || SRC_SKIP.has(e)) continue;
      const abs = join(d, e);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (level < depth) walk(abs, level + 1);
      } else if (st.isFile() && st.size < 300_000 && exts.includes(extname(e).toLowerCase()) && !TEST_FILE.test(e)) {
        try {
          const text = readFileSync(abs, "utf8");
          bytes += text.length;
          out.push({ file: abs, text });
        } catch {
          /* unreadable */
        }
      }
    }
  };
  walk(dir, 0);
  return out;
}

export type CliSource = { bin: string; ecosystem: string; dir: string; manifest: string };

/** Options of a declared CLI (package.json bin, pyproject script, Cargo or Go main) from its sources. Nothing is built or run. */
export function staticForCli(cli: CliSource): StaticCmd | undefined {
  const best = (cands: (StaticCmd | undefined)[]) => cands.filter((c): c is StaticCmd => Boolean(c)).sort((a, b) => weight(b) - weight(a))[0];
  const weight = (c: StaticCmd) => c.flags.length + c.positionals.length + c.subs.reduce((n, s) => n + 1 + s.flags.length, 0);
  if (cli.ecosystem === "python") {
    const files = sources(cli.dir, [".py"], 3, 60).filter((s) => /argparse|click|typer|optparse|docopt/.test(s.text));
    const pref = (f: string) => (new RegExp(`(^|/)(cli|__main__|main|${cli.bin.replace(/[^\w]/g, ".")})\\.py$`).test(f) ? 1 : 0);
    files.sort((a, b) => pref(b.file) - pref(a.file));
    for (const f of files.slice(0, 8)) {
      const r = pythonOptions(f.text);
      if (r) return r;
    }
    return undefined;
  }
  if (cli.ecosystem === "node") {
    const files = sources(cli.dir, [".js", ".mjs", ".cjs", ".ts"], 3, 60).filter((s) => /commander|yargs|parseArgs/.test(s.text));
    return best(files.map((f) => jsOptions(f.text)));
  }
  if (cli.ecosystem === "go") {
    const files = sources(cli.dir, [".go"], 3, 80).filter((s) => !/^package\s+\w+_test/m.test(s.text));
    return goOptions(files.map((f) => f.text).join("\n"));
  }
  if (cli.ecosystem === "rust") {
    const files = sources(join(cli.dir, existsSync(join(cli.dir, "src")) ? "src" : "."), [".rs"], 3, 80);
    return rustOptions(files.map((f) => f.text).join("\n"));
  }
  return undefined;
}

/** A declared command whose sources ask questions on the terminal and have no option parser: a menu, not a tool. Undefined when its options can be read. */
export function interactiveCause(cli: CliSource): string | undefined {
  const exts: Record<string, string[]> = { python: [".py"], node: [".js", ".mjs", ".cjs", ".ts"], go: [".go"], rust: [".rs"] };
  const e = exts[cli.ecosystem];
  if (!e || staticForCli(cli)) return undefined;
  const files = sources(cli.ecosystem === "rust" && existsSync(join(cli.dir, "src")) ? join(cli.dir, "src") : cli.dir, e, 3, 80);
  const lang = { python: "py", node: "js", go: "go", rust: "rs" }[cli.ecosystem];
  // A parser library anywhere in the package means the options live there, not in a menu.
  return promptCause(files.map((f) => f.text).join("\n"), lang);
}

// ---------- to crawler nodes ----------

/** The commands as the crawler sees them, so the same tool builder serves a command read from source and one read from `--help`. */
export function toNodes(root: StaticCmd): CrawlNode[] {
  const nodes: CrawlNode[] = [];
  // Options declared on a parent (argparse parents and root options, click group options, commander program options) are accepted before the subcommand: each subcommand tool carries them.
  const walk = (c: StaticCmd, path: string[], inherited: ParsedCliFlag[]) => {
    const flags = c.local ? c.flags : addFlags(c.flags, inherited);
    nodes.push({ path, help: "", parsed: { subcommands: c.subs.map((s) => s.name!).filter(Boolean), flags, positionals: c.positionals, summary: c.summary } });
    const down = c.local ? [] : addFlags(inherited, globalFlags(c.flags));
    for (const s of c.subs) if (s.name) walk(s, [...path, s.name], down);
  };
  walk(root, [], []);
  return nodes;
}
