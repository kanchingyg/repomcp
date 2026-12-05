import { basename } from "node:path";
import { flagPropertyName, type ParsedCliFlag } from "../adapters/cli-crawler.js";
import type { StaticCmd } from "./static-opts.js";

/**
 * Programs that read their own argv, or ask questions on the terminal. Both are read from source text only.
 *  - argv by hand: the script's own `usage:` string shows the shape; without one the tool takes free arguments.
 *  - interactive: a menu or prompts that need a person. A tool call has no terminal, so it is never served.
 */

const PARSER_LIB = /\b(argparse|optparse|click|typer|docopt|fire|commander|yargs|minimist|meow|cac|citty|clipanion|parseArgs|cobra|pflag|clap|structopt|getopts|getopt)\b|\bflag\.(?:String|Bool|Int|Duration|Parse|Var)|\bgetopts\b/;

/** What a prompt looks like, by language. Reading a file line by line (`while read line`) is not a prompt. */
const PROMPTS: Record<string, RegExp> = {
  py: /(?<![\w.])(?<!def )(?:raw_)?input\s*\(|\bconsole\.input\(|\bPrompt\.ask\(|\bgetpass\.getpass\(|\bquestionary\.|\binquirer\.|\bprompt_toolkit\b|\bcurses\.wrapper\(|\bcmd\.Cmd\b|\bsys\.stdin\.readline\(/,
  js: /\breadline\.createInterface\b|\brl\.question\(|\bfrom ["']readline["']|require\(["']readline["']\)|\b(?:inquirer|prompts|enquirer)\b\s*(?:\(|\.prompt)|\bprocess\.stdin\.(?:on|once|setRawMode)\b|\bprompt\(/,
  sh: /\bread\s+(?:-\w*\s+)*-\w*p\w*\b|\bselect\s+\w+\s+in\b/,
  go: /\bbufio\.New(?:Reader|Scanner)\(os\.Stdin\)|\bfmt\.Scan(?:ln|f)?\(|\bsurvey\.Ask|\bpromptui\./,
  rs: /\bstdin\(\)\.read_line\(|\bdialoguer\b|\binquire::/,
};

const EXT_LANG: Record<string, string> = { ".py": "py", ".js": "js", ".mjs": "js", ".cjs": "js", ".ts": "js", ".sh": "sh", ".bash": "sh", ".zsh": "sh", ".go": "go", ".rs": "rs" };

export const langOf = (ext: string, text = ""): string | undefined => EXT_LANG[ext] ?? (/^#!.*\bpython/.test(text) ? "py" : /^#!.*\bnode\b/.test(text) ? "js" : /^#!.*\b(ba|z|da)?sh\b/.test(text) ? "sh" : undefined);

/** Why the program cannot be driven by an agent: it waits for answers typed by a person. Undefined when it has a real option parser or a usage string. */
export function promptCause(text: string, lang: string | undefined): string | undefined {
  if (!lang || PARSER_LIB.test(text) || usageShape(text, [])) return undefined;
  const m = PROMPTS[lang]?.exec(text);
  return m ? `it reads answers from the terminal (\`${m[0].trim().slice(0, 40)}\`), a menu or prompts that need a person` : undefined;
}

/** A program that reads its own arguments (no parser library). */
export function readsArgv(text: string, lang: string | undefined): boolean {
  if (lang === "py") return /\bsys\.argv\b/.test(text);
  if (lang === "js") return /\bprocess\.argv\b/.test(text);
  if (lang === "sh") return /\$\{?[1-9@*]|\$#/.test(text);
  return false;
}

const CMD_WORD = /^(?:%s|%\(\w+\)s|%r|\{[^}]*\}|\$\{?\w+\}?|\$0|python[\d.]*|py|node|bash|sh|zsh|deno|ruby|perl|\.?\.?\/\S+|\S+\.(?:py|js|mjs|cjs|sh|bash|ts)|\+|\||sys\.argv\[0\]|argv\[0\]|process\.argv\[1\])$/;

/** The usage string a script prints when called wrongly, first line only, with the program's own name taken off. */
export function usageLine(text: string, names: string[]): { line: string; named: boolean } | undefined {
  for (const m of text.matchAll(/(["'`])[^"'`\n]{0,40}?\busage\s*:?\s*([^"'`\n]{3,200}?)\s*(?:\\n)?\1/gi)) {
    const toks = m[2].trim().split(/\s+/);
    let i = 0;
    while (i < toks.length && (CMD_WORD.test(toks[i]) || names.includes(basename(toks[i])))) i++;
    const rest = toks.slice(i).join(" ");
    if (rest) return { line: rest, named: i > 0 };
  }
  return undefined;
}

/** Positional arguments from a usage line: `<host> <port> [timeout]`. Undefined when it also has options (they would be lost) or no arguments. */
export function usageShape(text: string, names: string[]): { line: string; positionals: ParsedCliFlag[] } | undefined {
  const found = usageLine(text, names);
  if (!found) return undefined;
  const { line, named } = found;
  const cleaned = line.replace(/\[\s*-h\s*\]|\[\s*--help\s*\]|\[\s*-\?\s*\]/g, "").trim();
  if (/(^|\s|\[)--?[A-Za-z]/.test(cleaned)) return undefined;
  const positionals: ParsedCliFlag[] = [];
  for (const m of cleaned.matchAll(new RegExp(String.raw`<([\w .-]+?)>|\[([\w.-]+?)(?:\s*\.\.\.)?\]|(?<![\w[<])([A-Z][A-Z0-9_]{1,19}${named ? "|[a-z][a-z0-9_]{0,19}" : ""})(?:\.\.\.)?(?![\w\]>])`, "g"))) {
    const label = (m[1] ?? m[2] ?? m[3]).trim().replace(/\s+/g, "_");
    if (/^(or|and|options?|args?|arguments)$/i.test(label)) continue;
    const name = flagPropertyName(undefined, undefined, label);
    if (positionals.some((p) => p.name === name)) continue;
    positionals.push({ name, takesValue: true, positional: true, optional: m[2] !== undefined, description: `Positional: ${label}` });
  }
  return positionals.length && positionals.length <= 8 ? { line, positionals } : undefined;
}

/** A script that only reads argv by hand, as a command with the positionals its usage string names. */
export function handRolledSpec(text: string, names: string[]): StaticCmd | undefined {
  const u = usageShape(text, names);
  return u ? { flags: [], positionals: u.positionals, subs: [], summary: undefined } : undefined;
}
