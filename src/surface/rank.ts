import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { SurfaceKind } from "./types.js";

/**
 * Evidence scoring for "what does this repo serve". Every candidate surface gets a 0-100 score from
 * named signals; the top one is served only when it is strong and clearly ahead of the next one.
 * Otherwise the verdict is "ambiguous" with the ranked candidates and the flags that pick each.
 */
export type Candidate = {
  kind: SurfaceKind;
  /** Spec file, command name or route count, for humans. */
  source: string;
  score: number;
  /** Why it scored what it did. */
  signals: string[];
  /** Flags that make repomcp serve exactly this one. */
  choose: string;
};

/** A candidate below this is not served, however alone it is. */
export const FIT_MIN = 50;
/** The top candidate must lead the second by this much, or the answer is "ambiguous". */
export const MARGIN = 12;

const FIXTURE_TOKENS = new Set(["test", "tests", "testing", "testdata", "fixture", "fixtures", "example", "examples", "sample", "samples", "e2e", "mock", "mocks", "snapshot", "snapshots", "demo", "demos", "playground", "bench", "benchmark", "benchmarks", "perf", "tutorial", "tutorials", "cookbook", "templates", "template"]);
const API_DIRS = new Set(["docs", "doc", "api", "apis", "openapi", "swagger", "spec", "specs", "schema", "schemas", "description", "descriptions", "definitions", "contract", "contracts", "reference", "oas", "idl", "openapi-spec"]);
const HELPER = new Set(["extra", "tools", "tool", "util", "utils", "contrib", "misc", "dev", "devtools", "hack", "support", "ci", "packaging", "release", "deploy", "docker", "website", "site", "resources", "assets", "internal", "build-tools", "maintainers", "debug", "dos", "windows", "conformance", "xtask", "scripts"]);

const segs = (rel: string) => rel.split(/[\\/]/).filter(Boolean);

/** A path segment made of test/example/sample words ("specs-test", "__tests__", "examples"). */
export function isFixtureSeg(seg: string): boolean {
  return seg.toLowerCase().split(/[^a-z0-9]+/).some((t) => FIXTURE_TOKENS.has(t));
}

/** True when any directory on the path (the file name itself excluded) is a test/example/sample directory. */
export function inFixtureDir(rel: string): boolean {
  return segs(rel).slice(0, -1).some(isFixtureSeg);
}

export type Purpose = "tui" | "tutorial" | "template" | "framework" | "app" | "cli" | "api" | "mcp" | "library";

export type Facts = {
  names: Set<string>;
  purposes: Set<Purpose>;
  /** What the first lines (title and tagline) say the project is: the strongest statement it makes about itself. */
  headline: Set<Purpose>;
  /** Source files outside test/example dirs. */
  codeFiles: number;
  /** Several packages/apps side by side. */
  monorepo: boolean;
  isApp: boolean;
  /** The opening says "command-line" or "CLI" in so many words (not just "terminal"). */
  cliExplicit: boolean;
  /** The repo is about a spec or a schema (named so, or almost no code next to it). */
  specRepo: boolean;
};

const PURPOSE_WORDS: [Purpose, RegExp][] = [
  ["tutorial", /\b(tutorials?|courses?|curriculum|lessons?|learn(?:ing)?|interview questions|cheat ?sheets?|curated list|awesome[- ]list|study guide|handbook|bootcamp|workshops?|exercises|roadmap|for beginners|basics|cookbook)\b/i],
  ["template", /\b(boilerplate|starter kit|starter template|project template|template)\b/i],
  ["framework", /\b(frameworks?|micro-?frameworks?|toolkit|sdks?|middleware|a library|the library|libraries|package for|client library|bindings|plugin system|engine)\b/i],
  ["app", /\b(self-?hosted|drop-in replacement|replacement for|cms|website builder|desktop app(?:lication)?|web app(?:lication)?|dashboard|saas|open[- ]source alternative|all-in-one|docker[- ]compose|platform|workspace|chat ?bot|mobile app|browser extension|menu ?bar|gui)\b/i],
  ["tui", /\b(tui\b|terminal[- ](?:ui|user interface|application|app|file manager|emulator|multiplexer|editor|browser|client)|text[- ]based user interface|interactive terminal)/i],
  ["cli", /\b(command[- ]line|cli\b|terminal|shell)/i],
  ["api", /\b(rest(?:ful)? api|api server|http api|openapi|swagger|graphql api|backend api|endpoints?)\b/i],
  ["mcp", /\b(mcp|model context protocol)\b/i],
];

/** The README as prose: no code blocks, tags, badges or link targets. */
export function readmeProse(root: string): string {
  for (const f of ["README.md", "README.rst", "README.txt", "README", "readme.md"]) {
    try {
      return readFileSync(join(root, f), "utf8")
        .slice(0, 40_000)
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
        .replace(/[#*_>|`]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    } catch {
      /* next */
    }
  }
  return "";
}

/** What the README says the project is. Only the opening counts: that is where a project describes itself. */
export function purposesOf(prose: string, names: Set<string>, len = 1400): Set<Purpose> {
  const head = prose.slice(0, len);
  const out = new Set<Purpose>();
  for (const [p, re] of PURPOSE_WORDS) {
    // Docs links ("tutorials", "learn more") are everywhere: a tutorial repo says it in its opening or says it many times.
    if (p === "tutorial" && len > 300) {
      const hits = new Set([...head.matchAll(new RegExp(re.source, "gi"))].map((m) => m[0].toLowerCase()));
      if (hits.size >= 3 || re.test(prose.slice(0, 300))) out.add(p);
    } else if (p === "tui") {
      // Release notes further down mention TUIs in passing; a TUI app says so where it introduces itself.
      if (re.test(prose.slice(0, Math.min(len, 600)))) out.add(p);
    } else if (re.test(head)) out.add(p);
  }
  if ([...names].some((n) => /^(.*)(tutorial|basics|learn|course|awesome|cheatsheet|interview|bootcamp)(s)?$/.test(n))) out.add("tutorial");
  if ([...names].some((n) => /(starter|boilerplate|template)s?$/.test(n))) out.add("template");
  // A framework that also says "command line" in its opening is still a framework: its CLI is a helper.
  return out;
}

const COURSE_WORDS = /\b(programming assignments?|assignments?|labs?|homework|coursework|course project|class project|syllabus|students?|teaching assistants?|autograder|grading|exercises)\b/gi;
const COURSE_NOUN = /\b(class|course|university|college|school|semester|lecture)\b/i;
const GRADE_TARGET = /^(submit|handin|hand-in|turnin|grade|autograde|grading)\s*:/m;

/** A course or lab scaffold (assignment skeleton, student starter): the README speaks of assignments, labs or students in a class, or the Makefile has a submit/grade target. Its scripts are for students, not a tool. Returns the cause. */
export function scaffoldCause(root: string, prose: string): string | undefined {
  const head = prose.slice(0, 1400);
  const words = new Set([...head.matchAll(COURSE_WORDS)].map((m) => m[0].toLowerCase()));
  const course = COURSE_NOUN.test(head);
  let target: string | undefined;
  for (const f of ["Makefile", "makefile", "GNUmakefile", "justfile"]) {
    try {
      target = GRADE_TARGET.exec(readFileSync(join(root, f), "utf8"))?.[1];
      if (target) break;
    } catch {
      /* next */
    }
  }
  if (words.size >= 1 && course) return `README is about ${[...words][0]} in a ${COURSE_NOUN.exec(head)![0].toLowerCase()}`;
  if (target && words.size >= 1) return `Makefile has a \`${target}\` target and README speaks of ${[...words][0]}`;
  if (words.size >= 3) return `README speaks of ${[...words].slice(0, 3).join(", ")}`;
  return undefined;
}

export function nameTokens(names: Set<string>): string[] {
  return [...names].filter((n) => n.length > 1);
}

export function repoFacts(root: string, names: Set<string>, signals: { codeFiles: number; monorepo: boolean; isApp: boolean }): Facts {
  const prose = readmeProse(root);
  const purposes = purposesOf(prose, names);
  const specNamed = [...names].some((n) => /openapi|swagger|apispec|apidescription|oai$|^specs?$|specs$|schemas?$/.test(n));
  const specRepo = specNamed || (signals.codeFiles <= 20 && !purposes.has("cli"));
  return { names, purposes, cliExplicit: /\b(command[- ]line|cli\b)/i.test(prose.slice(0, 1400)), headline: purposesOf(prose, new Set(), 300), codeFiles: signals.codeFiles, monorepo: signals.monorepo, isApp: signals.isApp, specRepo };
}

/** Name a path points at, as people type it: lowercased, no dashes. */
export const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");

function nameMatch(word: string, names: Set<string>): "exact" | "partial" | undefined {
  const w = norm(word).replace(/(cli|rs|py|go|js)$/, "") || norm(word);
  const full = norm(word);
  if (names.has(full) || names.has(w) || [...names].some((n) => n.replace(/(cli|rs|py|go|js)$/, "") === w)) return "exact";
  if ([...names].some((n) => n.length > 2 && full.length > 2 && (n.startsWith(full) || full.startsWith(n) || n.endsWith(full)))) return "partial";
  return undefined;
}

const clamp = (n: number) => Math.max(0, Math.round(n));

export type SpecInfo = { rel: string; ops: number; title?: string; specCount: number; hasLegitSpecElsewhere: boolean };

export function scoreSpec(s: SpecInfo, f: Facts): Candidate {
  const sig: string[] = [];
  let score = 50;
  const parts = segs(s.rel);
  const dirs = parts.slice(0, -1);
  const stem = (parts[parts.length - 1] ?? "").replace(/\.(json|ya?ml)$/i, "").toLowerCase();
  const choose = s.rel ? `--spec ${s.rel}` : "--surface openapi";
  const base = (): Candidate => ({ kind: "openapi", source: s.rel || "spec", score: clamp(score), signals: sig, choose });
  if (dirs.some(isFixtureSeg)) {
    sig.push("sits in a test/fixture/example dir: test input, not the repo's own API");
    score = 10;
    return base();
  }
  if (dirs.length === 0) { score += 25; sig.push("at the repo root"); }
  else if (dirs.length <= 2 && dirs.some((d) => API_DIRS.has(d.toLowerCase()))) { score += 20; sig.push(`in ${dirs.join("/")}/`); }
  else if (dirs.length <= 2) { score += 5; }
  else { score -= 10; sig.push("deeply nested"); }
  if (/^(openapi|swagger|api|spec|oas)\b/.test(stem) || [...f.names].some((n) => n.length > 2 && norm(stem).includes(n))) { score += 10; sig.push("named like the API"); }
  if (f.specRepo) { score += 20; sig.push("repo is about specs/schemas"); }
  else if (s.ops > 250 && ([...f.purposes].some((p) => p === "cli" || p === "framework" || p === "tutorial"))) { score -= 30; sig.push(`${s.ops} operations in a project that is not about a spec`); }
  if (f.monorepo && dirs.length >= 2 && !f.specRepo && !dirs.some((d) => API_DIRS.has(d.toLowerCase()))) { score -= 15; sig.push("inside one package of a monorepo"); }
  if (s.specCount >= 4 && !f.specRepo && !s.hasLegitSpecElsewhere) { score -= 20; sig.push(`${s.specCount} specs in one repo look like test inputs`); }
  if (s.ops < 3) { score -= 20; sig.push("only a couple of operations"); }
  if (f.purposes.has("mcp") && !f.purposes.has("api") && !f.specRepo) { score -= 10; sig.push("README is about an MCP server, not this spec"); }
  return base();
}

export type CliInfo = { bin: string; relDir: string; ownMcp: "flag" | "stdio" | undefined; mentioned: number; hasSpec: boolean; /** Options read from the command's own source and the README calls it with arguments: a documented command, whatever the README's first line says. */ documented?: boolean; serves?: boolean; mcpScore?: number; mcpSignals?: string[] };

export function scoreCli(c: CliInfo, f: Facts): Candidate {
  const sig: string[] = [];
  const parts = segs(c.relDir);
  const m = nameMatch(c.bin, f.names);
  let score = 40;
  const choose = parts.length ? `--path ${c.relDir}` : "--surface cli";
  const out = (kind: "cli" | "mcp"): Candidate => ({ kind, source: c.bin, score: clamp(score), signals: sig, choose: kind === "mcp" ? choose.replace("--surface cli", "--surface mcp") : choose });
  if (parts.some(isFixtureSeg)) {
    sig.push("inside a test/example/sample dir");
    score = 10;
    return out(c.ownMcp ? "mcp" : "cli");
  }
  if (parts.length === 0) { score += 15; sig.push("declared at the repo root"); }
  else if (parts.length <= 2 && !parts.some((p) => HELPER.has(p.toLowerCase()))) { score += 5; }
  if (parts.some((p) => HELPER.has(p.toLowerCase()))) { score -= 25; sig.push("in a helper/tools folder"); }
  if (m === "exact") { score += 25; sig.push("named like the project"); }
  else if (m === "partial") { score += 10; sig.push("name resembles the project's"); }
  if (c.mentioned > 0) { score += Math.min(10, 2 + c.mentioned); sig.push("the README shows it"); }
  if (f.purposes.has("cli")) { score += 8; sig.push("README calls it a command-line tool"); }
  if (f.purposes.has("tutorial")) { score -= 25; sig.push("README reads as a tutorial/course/template"); }
  else if (f.purposes.has("framework") && !f.purposes.has("cli")) { score -= 15; sig.push("README describes a framework/library"); }
  const namedCli = /(^|[-_.])cli$|^cli$|cli$/i.test(c.bin) || parts.some((p) => /^cli$/i.test(p));
  if (namedCli) { score += 10; sig.push("named as the project's CLI"); }
  if (f.purposes.has("tui") && !f.cliExplicit && !namedCli) { score -= 50; sig.push("README describes an interactive terminal app: the command opens it, it is not a set of commands"); }
  if (f.isApp && m !== "exact") { score -= 20; sig.push("GUI app: this command is not its interface"); }
  if (f.headline.has("app") && !f.headline.has("cli") && !f.headline.has("framework") && !namedCli) { score -= 35; sig.push("README opens by describing an app/service, not a command-line tool"); }
  if (c.hasSpec) { score -= 20; sig.push("an API spec exists next to it: the CLI usually wraps it"); }
  if (c.documented && !c.ownMcp) { score += 25; sig.push("its options are read from source and the README calls it with arguments"); }
  if (c.ownMcp) {
    score += c.ownMcp === "flag" ? 40 : 25;
    sig.push(c.ownMcp === "flag" ? "ships its own MCP server" : "depends on an MCP SDK");
    if (f.purposes.has("mcp")) { score += 8; sig.push("README is about MCP"); }
    if (/mcp/i.test(c.bin)) { score += f.purposes.has("mcp") ? 12 : 8; sig.push("command named for MCP"); }
    // What the package says about itself (README start snippet, name, keywords, registry file) is independent evidence that it is an MCP server.
    if (c.mcpScore) { score += Math.min(25, Math.round(c.mcpScore / 3)); sig.push(...(c.mcpSignals ?? []).slice(0, 2)); }
    return out("mcp");
  }
  return out("cli");
}

export type McpPkgInfo = { name: string; relDir: string; score: number; signals: string[] };

/** An MCP server found by what its package says about itself, with no declared command to run in the checkout. */
export function scoreMcpPackage(m: McpPkgInfo, f: Facts): Candidate {
  const sig = [...m.signals];
  const parts = segs(m.relDir);
  let score = 40 + Math.min(35, Math.round(m.score / 2));
  const choose = parts.length ? `--surface mcp --path ${m.relDir}` : "--surface mcp";
  if (parts.some(isFixtureSeg)) {
    score = 10;
    sig.push("inside a test/example/sample dir");
  } else {
    if (parts.some((p) => HELPER.has(p.toLowerCase()))) { score -= 25; sig.push("in a helper/tools folder"); }
    if (f.purposes.has("mcp")) { score += 8; sig.push("README is about MCP"); }
    if (f.headline.has("framework") && !f.headline.has("mcp")) { score -= 20; sig.push("README opens by calling it a framework/library"); }
    if (f.isApp && !f.purposes.has("mcp")) { score -= 15; sig.push("GUI app"); }
  }
  return { kind: "mcp", source: m.name, score: clamp(score), signals: sig, choose };
}

export type ScriptInfo = { bin: string; rel: string; signals: string[]; mentioned: boolean; scripts: number };

/** A lone script that parses its arguments. Small repos are made of exactly this; in a big project a script is a helper. */
export function scoreScript(c: ScriptInfo, f: Facts): Candidate {
  const sig = [...c.signals];
  let score = 45;
  const m = nameMatch(c.bin, f.names);
  const parts = segs(c.rel);
  if (m === "exact") { score += 15; sig.push("named like the project"); }
  else if (m === "partial") { score += 8; sig.push("name resembles the project's"); }
  if (c.mentioned) { score += 8; sig.push("the README shows it"); }
  if (parts.length > 1) { score -= 8; sig.push("not at the repo root"); }
  if (parts.some((p) => HELPER.has(p.toLowerCase()) || isFixtureSeg(p))) { score -= 25; sig.push("in a helper/test folder"); }
  if (f.codeFiles <= 10) { score += 10; sig.push("small repo: the script is the project"); }
  else if (f.codeFiles > 40) { score -= 30; sig.push("big project: a script is a helper"); }
  else if (f.codeFiles > 15) { score -= 15; }
  if (c.scripts > 3) { score -= 8; sig.push(`${c.scripts} scripts: which one is the product?`); }
  if (f.purposes.has("tutorial")) { score -= 25; sig.push("README reads as a tutorial/course/template"); }
  if (f.purposes.has("framework") && !f.purposes.has("cli")) { score -= 15; sig.push("README describes a framework/library"); }
  if (f.isApp) { score -= 20; sig.push("GUI app"); }
  return { kind: "cli", source: parts.join("/") || c.bin, score: clamp(score), signals: sig, choose: "--surface cli" };
}

export type ScriptCollectionInfo = { count: number; mentioned: boolean; dirs: number };

/** Several small scripts and no package manifest: the repo is a box of tools, each script is one of them. */
export function scoreScriptCollection(c: ScriptCollectionInfo, f: Facts): Candidate {
  const sig = [`${c.count} scripts with command-line options, no package manifest`];
  let score = 55;
  if (c.mentioned) { score += 8; sig.push("the README shows them"); }
  if (f.codeFiles <= 12) { score += 10; sig.push("small repo: the scripts are the project"); }
  else if (f.codeFiles > 40) { score -= 30; sig.push("big project: scripts are helpers"); }
  else if (f.codeFiles > 20) { score -= 12; }
  if (c.count > 12) { score -= 10; sig.push("many scripts"); }
  if (f.purposes.has("tutorial")) { score -= 25; sig.push("README reads as a tutorial/course/template"); }
  if (f.purposes.has("framework") && !f.purposes.has("cli")) { score -= 15; sig.push("README describes a framework/library"); }
  if (f.isApp) { score -= 20; sig.push("GUI app"); }
  return { kind: "cli", source: `${c.count} scripts`, score: clamp(score), signals: sig, choose: "--surface cli" };
}

export type TasksInfo = { runner: string; rel: string; count: number; mentioned: boolean };

/** Makefile / justfile / package.json scripts used as a tool box: only worth serving when the repo is small or says so. */
export function scoreTasks(t: TasksInfo, f: Facts): Candidate {
  const sig = [`${t.count} ${t.runner} tasks in ${t.rel}`];
  let score = t.count >= 2 ? 50 : 42;
  if (t.mentioned) { score += 5; sig.push("the README shows how to run them"); }
  if (f.codeFiles <= 10) { score += 5; sig.push("small repo"); }
  else if (f.codeFiles > 30) { score -= 25; sig.push("big project: these are developer chores"); }
  else if (f.codeFiles > 12) { score -= 10; }
  if (f.purposes.has("tutorial")) { score -= 30; sig.push("README reads as a tutorial/course/template"); }
  if (f.purposes.has("framework") || f.purposes.has("app")) { score -= 15; sig.push("README describes a framework/app"); }
  if (f.isApp) { score -= 20; sig.push("GUI app"); }
  return { kind: "cli", source: `${t.runner} tasks`, score: clamp(score), signals: sig, choose: "--surface cli" };
}

export type RouteInfo = { count: number; files: number; hasSpec: boolean };

export function scoreRoutes(r: RouteInfo, f: Facts): Candidate {
  const sig: string[] = [`${r.count} routes in ${r.files} files`];
  let score = 45;
  if (r.count >= 10) score += 10;
  else if (r.count >= 3) score += 5;
  else if (f.codeFiles > 10) { score -= 15; sig.push("very few routes"); }
  else { score += 5; sig.push("small repo: its few routes are the project"); }
  if (r.files >= 2) score += 3;
  if (f.purposes.has("api")) { score += 20; sig.push("README describes an API"); }
  if (f.purposes.has("tutorial")) { score -= 35; sig.push("README reads as a tutorial/course/template"); }
  if (f.purposes.has("template") && !f.purposes.has("tutorial")) { score -= 5; sig.push("README calls it a template"); }
  if (f.headline.has("framework")) { score -= 35; sig.push("README opens by calling it a framework/library: its routes belong to examples"); }
  else if (f.purposes.has("framework") && !f.purposes.has("api")) { score -= 30; sig.push("README describes a framework/library: its routes belong to examples"); }
  if (f.isApp) { score -= 25; sig.push("GUI app: routes serve its own screens"); }
  if (f.headline.has("app")) { score -= 15; sig.push("README opens by describing an app/service"); }
  if (f.purposes.has("app") && !f.purposes.has("api")) { score -= 15; sig.push("README describes an app/platform"); }
  if (r.hasSpec) score -= 30;
  return { kind: "routes", source: `${r.count} routes`, score: clamp(score), signals: sig, choose: "--surface routes" };
}

export type Decision = { state: "clear" | "ambiguous" | "none"; top?: Candidate; shortlist: Candidate[] };

export function decide(cands: Candidate[]): Decision {
  const ranked = [...cands].sort((a, b) => b.score - a.score);
  const viable = ranked.filter((c) => c.score >= FIT_MIN);
  if (!viable.length) return { state: "none", shortlist: ranked.slice(0, 3) };
  if (viable.length === 1 || viable[0].score - viable[1].score >= MARGIN) return { state: "clear", top: viable[0], shortlist: viable.slice(0, 3) };
  return { state: "ambiguous", shortlist: viable.slice(0, 3) };
}

export function repoNameOf(root: string): string {
  return basename(resolve(root)).replace(/^.*__/, "").replace(/@[0-9a-f]{6,}$/, "");
}

/** A spec at the root or in a docs/api/specs folder: where a project keeps the contract it publishes. */
export function isLegitSpecLocation(rel: string): boolean {
  const dirs = segs(rel).slice(0, -1);
  if (dirs.some(isFixtureSeg)) return false;
  return dirs.length === 0 || (dirs.length <= 2 && dirs.some((d) => API_DIRS.has(d.toLowerCase())));
}
