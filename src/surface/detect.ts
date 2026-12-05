import { existsSync, readFileSync, readdirSync, lstatSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { cliSurface, findDeclaredClis, installCause, installCli, HELPER_DIRS, isToolDirBinary, manifestAbout, projectNames, readmeText, trustedBinary, type DeclaredCli } from "./cli.js";
import { declaresMcp, mcpSurface, type McpLaunch, type McpMode } from "./mcp.js";
import { MCP_NAME, claudeAddLine, clientSnippet, findMcpPackages, launchOf, readmePointers, type McpPackage } from "./mcp-detect.js";
import { bareScriptSurface, findScripts, findTasks, scriptCli, scriptCollectionSurface, scriptShim, staticScriptSurface, tasksSurface, type ScriptFile, type TaskFile } from "./scripts.js";
import { interactiveCause, staticForCli, toNodes } from "./static-opts.js";
import { commandNames, examplesFor, freeExamples } from "./examples.js";
import { discoveryFromNodes } from "../adapters/cli-crawler.js";
import { budgetHint, outsideBudget, startInspectBudget } from "../budget.js";
import { loadSpecs, openApiSurface, type OpenApiDoc } from "./openapi.js";
import { refineSurface } from "./essence.js";
import { findStaticRoutes, routesSurface, type StaticRoute } from "./routes.js";
import { FIT_MIN, decide, readmeProse, scaffoldCause, isLegitSpecLocation, repoFacts, scoreCli, scoreMcpPackage, scoreRoutes, scoreScript, scoreScriptCollection, scoreSpec, scoreTasks, type Candidate, type Facts } from "./rank.js";
import type { RepoKind, Surface, SurfaceKind, Verdict } from "./types.js";

export type DetectOptions = {
  baseUrl?: string;
  /** URL the spec was downloaded from; resolves relative servers. */
  specUrl?: string;
  /** Force a surface instead of the automatic pick. */
  surface?: SurfaceKind;
  /** Install declared CLIs that are not on PATH (uv/npm/cargo/go). */
  install?: boolean;
  /** Passed to a repo's own MCP server when it runs a tool. */
  allowWrite?: boolean;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  /** Wall-clock limit for probing the repo, in ms (0 = none). Default 10000, or REPOMCP_INSPECT_BUDGET_MS. Work stops there and the result says it is partial. */
  inspectBudgetMs?: number;
};

const UI_EXT = /\.(tsx|jsx|vue|svelte|astro)$/i;
const UI_DEPS = ["react", "react-dom", "vue", "svelte", "@sveltejs/kit", "astro", "next", "nuxt", "solid-js", "@angular/core", "expo", "react-native", "electron", "@tauri-apps/api", "preact"];
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "target", ".wrangler", "vendor", "coverage"]);

type Signals = { uiFiles: number; uiDeps: string[]; libEntry?: string; uiTop: Set<string>; codeFiles: number; monorepo: boolean };

const CODE_EXT = /\.(tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|c|cc|cpp|h|cs|rb|php|swift|scala|ex|exs)$/i;
const FIXTURE_TOP = /^(tests?|__tests__|fixtures?|examples?|samples?|e2e|docs?|website|site|demo|demos|benchmarks?)$/i;

function scanSignals(root: string): Signals {
  let uiFiles = 0;
  let codeFiles = 0;
  const uiTop = new Set<string>();
  let seen = 0;
  const stack = [root];
  while (stack.length && seen < 8000) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (SKIP.has(e) || e.startsWith(".")) continue;
      const abs = join(dir, e);
      seen++;
      try {
        if (lstatSync(abs).isDirectory()) stack.push(abs);
        else if (UI_EXT.test(e)) {
          uiFiles++;
          uiTop.add(relative(root, abs).split(/[\\/]/)[0]);
        }
        if (CODE_EXT.test(e) && !FIXTURE_TOP.test(relative(root, abs).split(/[\\/]/)[0])) codeFiles++;
      } catch {
        /* skip */
      }
    }
  }
  const uiDeps: string[] = [];
  let libEntry: string | undefined;
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      const deps = { ...(pkg.dependencies as object), ...(pkg.devDependencies as object) } as Record<string, string>;
      uiDeps.push(...UI_DEPS.filter((d) => d in deps));
      if ((pkg.exports || pkg.main || pkg.module || pkg.name) && !pkg.private) libEntry = "package.json";
    } catch {
      /* bad json */
    }
  }
  if (!libEntry && existsSync(join(root, "pyproject.toml"))) libEntry = "pyproject.toml";
  if (!libEntry && existsSync(join(root, "Cargo.toml")) && existsSync(join(root, "src", "lib.rs"))) libEntry = "Cargo.toml";
  const monorepo = ["packages", "apps", "crates", "services", "sites", "libs", "modules"].some((d) => {
    try {
      return readdirSync(join(root, d)).filter((x) => !x.startsWith(".")).length >= 2;
    } catch {
      return false;
    }
  });
  return { uiFiles, uiDeps, libEntry, uiTop, codeFiles, monorepo };
}

type Entry = { cand: Candidate; spec?: OpenApiDoc; cli?: DeclaredCli; mcp?: McpMode; routes?: StaticRoute[]; pkg?: McpPackage; script?: ScriptFile; scripts?: ScriptFile[]; tasks?: TaskFile };

const MAX_SKIPPED = 8;
const kindOfCandidate = (k: SurfaceKind): RepoKind => (k === "mcp" ? "mcp" : k === "cli" ? "cli" : k === "library" ? "library" : "api");

/**
 * Decide what a repo is and which of its machine interfaces to serve.
 * Every surface found (OpenAPI spec, declared CLI, a repo's own MCP server, scanned routes) is scored
 * from evidence (see rank.ts). The top one is served only when it is strong and clearly ahead;
 * otherwise the verdict is "ambiguous" and lists the ranked candidates with the flags that pick each.
 * GUI apps, libraries and tutorials without a strong surface are not a fit.
 */
export async function detectRepo(root: string, opts: DetectOptions = {}): Promise<Verdict> {
  startInspectBudget(opts.inspectBudgetMs);
  const skipped: Verdict["skipped"] = [];
  const hints: string[] = [];
  const signals = scanSignals(root);
  let isApp = signals.uiFiles >= 15 || (signals.uiDeps.length > 0 && signals.uiFiles >= 5);
  const names = projectNames(root);
  const facts = (): Facts => repoFacts(root, names, { codeFiles: signals.codeFiles, monorepo: signals.monorepo, isApp });
  const entries: Entry[] = [];
  const isFileRoot = existsSync(root) && !lstatSync(root).isDirectory();

  // OpenAPI specs.
  const specs = loadSpecs(root).filter((s) => s.operations.length);
  const rel = (s: OpenApiDoc) => (isFileRoot ? "" : relative(root, s.file));
  const legitElsewhere = specs.some((s) => isLegitSpecLocation(rel(s)));
  const f0 = facts();
  const scoredSpecs = specs
    .map((s) => ({ s, cand: scoreSpec({ rel: rel(s), ops: s.operations.length, title: s.title, specCount: specs.length, hasLegitSpecElsewhere: legitElsewhere }, f0) }))
    .sort((a, b) => b.cand.score - a.cand.score || b.s.operations.length - a.s.operations.length);
  const bestSpec = scoredSpecs[0];
  for (const x of scoredSpecs) {
    // A rival spec is one in another folder with real evidence; variants of the best spec in its own folder are only mentioned.
    const rival = x === bestSpec || (x.cand.score >= FIT_MIN && dirname(rel(x.s)) !== dirname(rel(bestSpec.s)) && (x.s.title ?? rel(x.s)) !== (bestSpec.s.title ?? ""));
    if (rival) entries.push({ cand: x.cand, spec: x.s });
    else skipped.push({ kind: "openapi", source: rel(x.s), why: `another spec (${x.s.operations.length} operations${x.s.title ? `, ${x.s.title}` : ""})${x.cand.score < FIT_MIN ? ": looks like a test input or variant" : ""}; use --spec ${rel(x.s)} to serve it` });
  }
  const strongSpec = entries.some((e) => e.cand.kind === "openapi" && e.cand.score >= FIT_MIN);

  // Declared CLIs, and the ones that ship an MCP server of their own.
  const readme = readmeText(root);
  const declared = findDeclaredClis(root);
  const mcpPkgs = findMcpPackages(root);
  const pkgOf = (cli: DeclaredCli) => mcpPkgs.find((p) => p.dir === cli.dir && p.ecosystem === (cli.ecosystem === "node" ? "node" : cli.ecosystem === "python" ? "python" : ""));
  const fewClis = declared.length >= 2 && declared.length <= 3 && declared.every((c) => !relative(root, c.dir).split(/[\\/]/).some((p) => HELPER_DIRS.has(p.toLowerCase())));
  const scoreClis = (f: Facts) => {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].cli || entries[i].pkg) entries.splice(i, 1);
    for (const cli of declared) {
      const pkg = pkgOf(cli);
      const mcp = declaresMcp(cli.dir, cli.bin) ?? (pkg ? "stdio" : undefined);
      const esc = cli.bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mentioned = (readme.match(new RegExp(`(?<![\\w-./])${esc}(?![\\w-])`, "g")) ?? []).length;
      const documented = !mcp && (cli.ecosystem === "python" || cli.ecosystem === "node") && staticForCli(cli) !== undefined && freeExamples(root, commandNames(cli.bin)).some((x) => (x.args.args as unknown[]).length > 0);
      const cand = scoreCli({ bin: cli.bin, relDir: relative(root, cli.dir), ownMcp: mcp, mentioned, documented, hasSpec: strongSpec, mcpScore: declaresMcp(cli.dir, cli.bin) ? undefined : pkg?.score, mcpSignals: pkg?.signals }, f);
      entries.push({ cand, cli, mcp, pkg });
    }
    // MCP servers no declared command covers (a scoped bin name, a package that is only started through npx/uvx): their own candidates.
    for (const pkg of mcpPkgs) {
      if (declared.some((c) => pkgOf(c) === pkg)) continue;
      entries.push({ cand: scoreMcpPackage({ name: pkg.name, relDir: relative(root, pkg.dir), score: pkg.score, signals: pkg.signals }, f), pkg, mcp: "stdio" });
    }
  };
  scoreClis(f0);

  // Scanned routes are only worth a look when nothing stronger is there.
  const bestCli = Math.max(0, ...entries.filter((e) => e.cli).map((e) => e.cand.score));
  if (opts.surface === "routes" || (!strongSpec && (isApp || bestCli < 70))) {
    const routes = await findStaticRoutes(root);
    // A backend that lives apart from the UI code is an API in its own right, not the UI's plumbing.
    const wasApp = isApp;
    if (isApp && routes.length >= 3 && routes.every((r) => !signals.uiTop.has(r.file.split("/")[0]))) isApp = false;
    if (wasApp !== isApp) scoreClis(facts());
    if (routes.length) entries.push({ cand: scoreRoutes({ count: routes.length, files: new Set(routes.map((r) => r.file)).size, hasSpec: strongSpec }, facts()), routes });
  }

  // The smallest repos: a lone script that parses arguments, a Makefile/justfile/package.json scripts used as a tool box.
  const { found: scripts, unsafe: unsafeScripts, bare: bareScripts, interactive: interactiveScripts } = findScripts(root);
  const readmeAll = readmeText(root);
  const mentions = (w: string) => w.length > 2 && readmeAll.includes(w);
  const addSmall = () => {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].script || entries[i].scripts || entries[i].tasks) entries.splice(i, 1);
    const f = facts();
    // Several scripts and no package manifest: a script collection, each script its own tool. Otherwise each script is a weak candidate on its own.
    const specMembers = scripts.filter((sc) => sc.spec || opts.install);
    // Runnable scripts with no option parser join a collection that already has scripts with options.
    const members = specMembers.length >= 1 && !declared.length ? [...specMembers, ...bareScripts.filter((b) => b.meant)] : specMembers;
    const manifest = ["package.json", "pyproject.toml", "setup.py", "setup.cfg", "Cargo.toml", "go.mod", "CMakeLists.txt"].some((m) => existsSync(join(root, m)));
    if (members.length >= 2 && !manifest && !declared.length) {
      entries.push({ cand: scoreScriptCollection({ count: members.length, mentioned: members.some((sc) => mentions(sc.rel) || mentions(sc.bin)), dirs: new Set(members.map((m) => dirname(m.rel))).size }, f), scripts: members });
    } else for (const sc of scripts) entries.push({ cand: scoreScript({ bin: sc.bin, rel: sc.rel, signals: sc.signals, mentioned: mentions(sc.rel) || mentions(sc.bin), scripts: scripts.length }, f), script: sc });
    // A lone script that reads its argv by hand and has no usage string to read: served with free arguments when the README shows how to call it.
    if (!declared.length && !scripts.length) {
      for (const sc of bareScripts) {
        if (!sc.handRolled || !freeExamples(root, commandNames(sc.rel, sc.bin)).some((x) => (x.args.args as unknown[]).length > 0)) continue;
        entries.push({ cand: scoreScript({ bin: sc.bin, rel: sc.rel, signals: [...sc.signals, "reads its arguments by hand; the README shows how to call it"], mentioned: true, scripts: bareScripts.length }, f), script: sc });
      }
    }
    for (const tf of findTasks(root, declared.length > 0)) entries.push({ cand: scoreTasks({ runner: tf.runner, rel: tf.rel, count: tf.tasks.length, mentioned: tf.tasks.some((t) => mentions(`${tf.runner === "npm" ? "npm run" : tf.runner} ${t.name}`)) }, f), tasks: tf });
  };
  addSmall();
  // A course or lab scaffold: its scripts are for the students who fill it in.
  const scaffold = scaffoldCause(root, readmeProse(root));
  if (scaffold && !strongSpec) for (const e of entries) e.cand = { ...e.cand, score: Math.max(0, e.cand.score - 45), signals: [...e.cand.signals, `course/lab scaffold (${scaffold})`] };
  const unsafeHint = unsafeScripts.length && !scripts.length ? (`Scripts found but not served, because nothing says they handle --help safely (asking for help could run them): ${unsafeScripts.slice(0, 3).join(", ")}. Give one an argparse/click/getopts help, or wrap it in a Makefile target.`) : undefined;

  const prose = readmeProse(root).slice(0, 600);
  const mcpProduct = ([...names].some((n) => /mcp/.test(n)) || mcpPkgs.some((p) => p.score >= 70 && MCP_NAME.test(p.name)) || (facts().headline.has("mcp") && !facts().headline.has("api") && !facts().headline.has("app"))) && !/\b(proxy|bridge|gateway|adapter|inspector|to[- ]openapi)\b/i.test(prose);
  // An MCP server is not wrapped: say so and show how to use it as it is.
  let existing: Entry | undefined;

  // Pick, build, and let what happened count as evidence: a command that was found but served nothing, or an "MCP server" that never answered, loses points and the next candidate gets its turn.
  let chosen: Entry | undefined;
  let ambiguous: Candidate[] | undefined;
  const surfaces: Surface[] = [];
  let primary: Surface | undefined;
  const reuse = new Map<Entry, Awaited<ReturnType<typeof buildSurface>>>();
  const byScore = () => [...entries].sort((a, b) => b.cand.score - a.cand.score);
  let ranked = byScore();
  for (let round = 0; round < 3; round++) {
    chosen = undefined;
    ambiguous = undefined;
    ranked = byScore();
    if (opts.surface) {
      const want = opts.surface;
      chosen = ranked.find((e) => (want === "cli" ? e.cand.kind === "cli" || e.cand.kind === "mcp" : e.cand.kind === want));
    } else {
      // Commands declared by one manifest are one product (black + blackd, http + httpie): only the best of them competes.
      const family = new Set<string>();
      // A repo that declares only a few commands (two or three, none in a tooling folder) is one product: they do not compete, they are served together.
      const compete = ranked.filter((e) => !e.cli || (!family.has(fewClis ? "*" : e.cli.manifest) && (family.add(fewClis ? "*" : e.cli.manifest), true)));
      const d = decide(compete.map((e) => e.cand));
      if (d.state === "clear") chosen = ranked.find((e) => e.cand === d.top);
      else if (d.state === "ambiguous") {
        // A candidate that would serve no tool is not a choice: only surfaces that can be listed stay on the shortlist. (A declared command that is not installed cannot be checked and stays.)
        const live: Candidate[] = [];
        for (const c of d.shortlist) {
          const e = entries.find((x) => x.cand === c);
          if (e && !e.cli && !e.pkg) {
            let b = reuse.get(e);
            if (!b) reuse.set(e, (b = await buildSurface(e, root, opts, hints, false)));
            if (!b.surface.tools.length) continue;
          }
          live.push(c);
        }
        if (live.length >= 2) ambiguous = live;
        else if (live.length === 1) chosen = entries.find((x) => x.cand === live[0]);
        else hints.push(`Several surfaces scored close, but none of them lists a tool: ${d.shortlist.map((c) => `${c.kind} ${c.source}`).join(", ")}.`);
      }
    }
    if (!chosen) break;
    // Only a project that is about MCP counts as "already an MCP server". A product with an MCP mode (an API server, a docs tool, an MCP-to-OpenAPI proxy) keeps its real purpose.
    if (!opts.surface && chosen.cand.kind === "mcp" && mcpProduct) {
      existing = chosen;
      chosen = undefined;
      break;
    }
    surfaces.length = 0;
    let built = reuse.get(chosen);
    if (!built) {
      built = await buildSurface(chosen, root, opts, hints, opts.surface === "cli" || chosen.cand.kind === "mcp");
      reuse.set(chosen, built);
      if (fewClis && chosen.cli && chosen.cand.kind === "cli" && !chosen.mcp && !chosen.pkg) await addSiblingClis(built.surface, chosen, entries, root, opts, hints);
    }
    refineSurface(built.surface);
    surfaces.push(built.surface);
    if (built.surface.tools.length > 0) primary = built.surface;
    const failedMcp = chosen.cand.kind === "mcp" && built.ranBin && built.surface.kind !== "mcp";
    const servedNothing = built.ranBin && built.surface.tools.length === 0;
    // An "MCP server" that never answered but whose commands work is still a CLI; one that serves nothing at all is out.
    if (opts.surface || !(failedMcp || servedNothing)) break;
    const why = failedMcp ? "its MCP server did not answer" : "it ran but served no commands";
    chosen.cand = { ...chosen.cand, kind: failedMcp ? "cli" : chosen.cand.kind, score: chosen.cand.score - (servedNothing ? 45 : 25), signals: [...chosen.cand.signals, why] };
    primary = undefined;
    // The demoted entry is still the only thing to report when nothing else qualifies.
  }
  ranked = byScore();

  for (const e of ranked) {
    if (e === chosen || e === existing || (e.spec && skipped.some((k) => k.source === rel(e.spec!)))) continue;
    if (skipped.length >= MAX_SKIPPED) break;
    const top = chosen?.cand;
    skipped.push({
      kind: e.cand.kind,
      source: e.cli ? `${e.cli.bin} (${e.cli.ecosystem} CLI) (${relative(root, e.cli.manifest)})` : e.cand.source,
      why: top ? `scored ${e.cand.score} against ${top.score} for ${top.kind} ${top.source}${e.cand.signals.length ? ` (${e.cand.signals.slice(0, 2).join("; ")})` : ""}; choose it with ${e.cand.choose}` : `scored ${e.cand.score}; choose it with ${e.cand.choose}`,
    });
  }

  let kind: RepoKind;
  let fit: boolean;
  let reason: string;
  const pointers = !primary && !ambiguous && !existing ? readmePointers(root, mcpPkgs) : [];
  if (existing) {
    kind = "already-mcp";
    fit = false;
    const pkg = existing.pkg;
    reason = `This repo already is an MCP server (${existing.cand.signals.slice(0, 3).join("; ")}). Use it as it is; repomcp does not wrap an MCP server.`;
    if (pkg) {
      hints.push(`Use it directly: ${clientSnippet(pkg)}`);
      hints.push(`Claude Code: ${claudeAddLine(pkg)}${pkg.published ? "" : "  (the package looks unpublished: build this checkout and point the command at it)"}`);
    } else if (existing.cli) {
      const run = existing.mcp === "flag" ? `${existing.cli.bin} --mcp` : existing.cli.bin;
      hints.push(`Install it (${existing.cli.install.join(" ")}), then point your client at the command: ${run}`);
    }
    hints.push(`To serve it through repomcp anyway (for --budget or a remote URL): repomcp serve ${root} --surface mcp --install`);
  } else if (!primary && !ambiguous && pointers.length) {
    kind = "already-mcp";
    fit = false;
    reason = `The README points to an MCP server that already exists: ${pointers[0].how}. Use that instead of wrapping this repo.`;
    for (const x of pointers) hints.push(`Use it directly: ${x.add}`);
  } else if (primary?.kind === "mcp") {
    kind = "mcp";
    fit = true;
    reason = `Ships its own MCP server (${primary.tools.length} tools); served as is.`;
  } else if (primary?.kind === "openapi" || primary?.kind === "routes") {
    kind = "api";
    fit = true;
    reason = primary.kind === "openapi" ? `HTTP API with an OpenAPI spec (${primary.tools.length} operations).` : `HTTP routes found by scanning code (${primary.tools.length}); no spec, so expect gaps.`;
  } else if (primary?.kind === "cli") {
    kind = "cli";
    fit = true;
    reason = chosen?.tasks ? `Task runner: ${primary.tools.length} ${chosen.tasks.runner} tasks become tools.` : chosen?.scripts ? `Script collection: ${chosen.scripts.length} scripts, ${primary.tools.length} tools.` : chosen?.script ? `Single script (${chosen.script.rel}) with ${primary.tools.length} commands.` : `Command-line tool with ${primary.tools.length} commands.`;
  } else if (ambiguous) {
    kind = kindOfCandidate(ambiguous[0].kind);
    fit = false;
    reason = `Ambiguous: ${ambiguous.length} surfaces fit about equally (${ambiguous.map((c) => `${c.kind} ${c.source} ${c.score}`).join(", ")}). Pick one.`;
  } else if (surfaces[0]?.interactive) {
    kind = "cli";
    fit = false;
    reason = `Interactive: ${surfaces[0].label}: ${surfaces[0].interactive}. A tool call has no terminal and stdin is closed, so it would wait for input that never comes; give it options (argparse, click, flags) first.`;
  } else if (surfaces[0]) {
    // The surface was chosen but serves nothing: say why, never claim a fit with 0 tools.
    kind = chosen?.cand.kind === "mcp" || surfaces[0].kind === "mcp" ? "mcp" : surfaces[0].kind === "cli" ? "cli" : "api";
    fit = false;
    reason = `${surfaces[0].label} was found but serves nothing yet: ${hints.find((h) => h.startsWith("Install of")) ?? surfaces[0].notes[0] ?? "see the hints"}`;
    hints.push(...surfaces[0].notes);
  } else if (interactiveScripts.length && !isApp) {
    kind = "cli";
    fit = false;
    reason = `Interactive: ${interactiveScripts[0].rel}: ${interactiveScripts[0].interactive}. A tool call has no terminal and stdin is closed, so it would wait for input that never comes; give it options (argparse, click, flags) first.`;
  } else if (scaffold && !strongSpec) {
    kind = "app";
    fit = false;
    reason = `Course or lab scaffold (${scaffold}): its scripts and tasks are for students working through it, not a tool to call.`;
  } else if (isApp) {
    kind = "app";
    fit = false;
    reason = `GUI app (${signals.uiFiles} UI files${signals.uiDeps.length ? `, ${signals.uiDeps.join(", ")}` : ""}) with no API spec or CLI. An MCP over its screens makes no sense; give it an OpenAPI spec or a CLI first.`;
  } else if (signals.libEntry) {
    kind = "library";
    fit = false;
    reason = `Looks like a library (${signals.libEntry}) with no CLI or HTTP interface. Library calls are not served yet.`;
  } else {
    kind = "unknown";
    fit = false;
    reason = "No machine interface found (no OpenAPI spec, no declared CLI, no HTTP routes).";
  }
  if (!chosen && !ambiguous && !existing) {
    for (const e of ranked.filter((x) => x.cand.score >= 25).slice(0, 2)) {
      hints.push(`Weak candidate, not served: ${e.cand.kind} ${e.cand.source} (score ${e.cand.score}${e.cand.signals.length ? `: ${e.cand.signals.slice(0, 2).join("; ")}` : ""}). Force it with ${e.cand.choose}.`);
    }
  }
  if (kind === "api" && primary?.kind === "routes") hints.push("Add an OpenAPI spec (openapi.json/yaml) to get exact parameters.");
  if (ambiguous) {
    for (const c of ambiguous) {
      const b = [...reuse].find(([e]) => e.cand === c)?.[1];
      const names = b?.surface.tools.length ? ` [${b.surface.tools.length} tools: ${b.surface.tools.slice(0, 4).map((t) => t.name).join(", ")}${b.surface.tools.length > 4 ? ", ..." : ""}]` : "";
      hints.push(`${c.kind} ${c.source} (score ${c.score}${c.signals.length ? `: ${c.signals.slice(0, 2).join("; ")}` : ""})${names}: add ${c.choose}`);
    }
  }

  if (unsafeHint && !fit && kind !== "already-mcp" && !reason.startsWith("Interactive")) hints.push(unsafeHint);
  const cut = budgetHint();
  if (cut) hints.push(cut);
  if (!fit && !ambiguous) hints.unshift(`Not served: ${reason}`);
  return { root, kind, fit, reason, surfaces, primary, skipped, hints, candidates: ranked.slice(0, 5).map((e) => e.cand), ambiguous: Boolean(ambiguous), ...(ambiguous ? { shortlist: ambiguous } : {}) };
}

/** The other commands the repo declares (there are only two or three): their tools join the main one's, each named after its command. */
async function addSiblingClis(main: Surface, chosen: Entry, entries: Entry[], root: string, opts: DetectOptions, hints: string[]): Promise<void> {
  const labels = [main.label];
  for (const e of entries) {
    if (!e.cli || e === chosen || e.cand.kind !== "cli" || e.mcp || e.pkg) continue;
    const b = await buildSurface(e, root, opts, hints, false);
    const fresh = b.surface.tools.filter((t) => !main.tools.some((x) => x.name === t.name));
    if (!fresh.length) {
      hints.push(`${e.cli.bin} is also declared but serves nothing yet: ${b.surface.notes[0] ?? "see its notes"}`);
      continue;
    }
    for (const t of fresh) {
      main.tools.push(t);
      main.handlers[t.name] = b.surface.handlers[t.name];
    }
    labels.push(b.surface.label);
    main.executable = main.executable || b.surface.executable;
    main.notes.push(...b.surface.notes.filter((n) => !main.notes.includes(n)));
  }
  if (labels.length > 1) main.label = labels.join(" + ");
}

async function buildSurface(e: Entry, root: string, opts: DetectOptions, hints: string[], asCli: boolean): Promise<{ surface: Surface; ranBin: boolean }> {
  if (e.spec) return { surface: openApiSurface(e.spec, root, { baseUrl: opts.baseUrl, specUrl: opts.specUrl, fetchImpl: opts.fetchImpl }), ranBin: false };
  if (e.routes) return { surface: routesSurface(e.routes, { baseUrl: opts.baseUrl, fetchImpl: opts.fetchImpl }), ranBin: false };
  if (e.tasks) return { surface: tasksSurface(e.tasks, root), ranBin: false };
  if (e.scripts) return { surface: await scriptCollectionSurface(e.scripts, root, Boolean(opts.install)), ranBin: Boolean(opts.install) };
  if (e.script) {
    const sc = e.script;
    // Options read from the source: nothing runs, so no --install is needed to list the tools.
    if (sc.spec) return { surface: staticScriptSurface(sc), ranBin: false };
    if (sc.bare) return { surface: bareScriptSurface(sc), ranBin: false };
    const cli = scriptCli(sc, root);
    // Without readable options the only way to learn them is to run the script with --help, which runs the repo's own code: it waits for --install.
    if (!opts.install) {
      return { surface: { kind: "cli", source: sc.rel, label: `${sc.bin} (script)`, confidence: "medium", executable: false, tools: [], handlers: {}, notes: [`${sc.rel} looks like a command-line script (${sc.signals.join("; ")}) but its options could not be read from the source. Rerun with --install: repomcp then runs \`${sc.interpreter} ${sc.rel} --help\` to read them (this executes the repo's code).`] }, ranBin: false };
    }
    hints.push(`--install ran ${sc.rel} with --help (it executes the repo's own code). Only use it on repos you trust.`);
    const s = await cliSurface(cli, root, scriptShim(sc));
    return { surface: { ...s, label: `${sc.bin} (${sc.interpreter} script)` }, ranBin: true };
  }
  if (!e.cli) return packageSurface(e.pkg!, root, opts, hints);
  const cli = e.cli;
  const where = relative(root, cli.manifest);
  // A menu or prompts that need a person: never installed, never run, nothing served.
  const asks = interactiveCause(cli);
  if (asks) return { surface: { kind: "cli", source: where, label: `${cli.bin} (${cli.ecosystem} CLI)`, confidence: "low", executable: false, tools: [], handlers: {}, notes: [`${cli.bin} is interactive: ${asks}. A tool call has no terminal, so it would wait for input that never comes. Not served.`], interactive: asks }, ranBin: false };
  let bin = trustedBinary(cli.bin, root);
  let installFailed = false;
  const install = () => {
    hints.push(`--install ran the repo's own build code for ${cli.bin} (${[...(cli.prepare ?? []), cli.install].map((c) => c.join(" ")).join(" && ")}). Only use it on repos you trust.`);
    const r = outsideBudget(() => installCli(cli, root));
    if (!r.ok) {
      hints.push(`Install of ${cli.bin} failed: ${installCause(r.output)}`);
      installFailed = true;
    }
    bin = trustedBinary(cli.bin, root);
  };
  // A same-named command that is not in a tool dir may be a different project's (a Python `yq` for a Go `yq`): --install builds the repo's own.
  let installed = false;
  if (opts.install && (!bin || !isToolDirBinary(bin))) {
    install();
    installed = true;
  }
  const mcpMode = e.mcp;
  if (!bin && mcpMode) hints.push(`${cli.bin} ships its own MCP server; with --install repomcp serves it as is.`);
  const run = async () => {
    const mcp = bin && mcpMode && !asCli ? await mcpSurface(bin, cli.bin, where, opts, mcpMode, cli.dir) : undefined;
    return mcp ?? (await cliSurface(cli, root));
  };
  let s = await run();
  // The checkout would not build or start, but the same package is published: run that, and say so.
  if (opts.install && e.pkg?.published && mcpMode && !asCli && s.kind !== "mcp") {
    const alt = await packageSurface(e.pkg, root, opts, hints, true);
    if (alt.surface.kind === "mcp" && alt.surface.tools.length) return { surface: alt.surface, ranBin: true };
  }
  // A leftover install of the same name (an earlier failed or partial build) serves nothing: with --install, build it again once.
  if (opts.install && !installed && bin && !s.tools.length) {
    install();
    if (bin) s = await run();
  }
  // Not installed and no install asked for: read the options from the sources. Nothing is built or run; a call needs the command on PATH (or --install).
  // Also when a command is installed but dies on --help (a package that does not declare its dependencies): the options are still in the source, and a call then fails honestly.
  if (!s.tools.length && !mcpMode) {
    const spec = staticForCli(cli);
    if (spec) {
      const d = discoveryFromNodes(cli.bin, () => {
        const b = trustedBinary(cli.bin, root);
        if (!b) throw new Error(`${cli.bin} is not installed. Serve with --install (builds it from this repo: trusted repos only) or install it yourself: ${[...(cli.prepare ?? []), cli.install].map((c) => c.join(" ")).join(" && ")}`);
        return b;
      }, toNodes(spec), { about: manifestAbout(cli.manifest), examples: (path, parsed) => examplesFor(root, commandNames(cli.bin), path, parsed) });
      if (d.tools.length) {
        return {
          surface: { kind: "cli", source: where, label: `${cli.bin} (${cli.ecosystem} CLI)`, confidence: "medium", executable: true, tools: d.tools, handlers: d.handlers, notes: [`${cli.bin}: options were read from the source; nothing was built or run${bin ? `; \`${cli.bin} --help\` itself failed, so a call may fail too` : ""}. A call needs ${cli.bin} on PATH: rerun with --install to build it from this repo (trusted repos only), or install it yourself. Tools that do not read as read-only need --allow-write.`] },
          ranBin: false,
        };
      }
    }
  }
  if (!s.tools.length && !bin) s.notes.push(installFailed ? "The install failed (see the hint above), so nothing is served." : "Not installed, so nothing is served. Rerun with --install (runs the repo's build code), or install it first.");
  return { surface: s, ranBin: Boolean(bin) };
}


/** An MCP server known from its package, not from a command the checkout can run: start the published package (npx/uvx), only with --install. */
async function packageSurface(pkg: McpPackage, root: string, opts: DetectOptions, hints: string[], fallback = false): Promise<{ surface: Surface; ranBin: boolean }> {
  const source = relative(root, pkg.manifest);
  const label = `${pkg.name} (MCP server)`;
  const snippet = clientSnippet(pkg);
  const base = { kind: "mcp" as const, source, label, confidence: "high" as const, handlers: {}, tools: [] };
  const l = launchOf(pkg);
  if (!opts.install) {
    return { surface: { ...base, executable: false, notes: [`${pkg.name} is itself an MCP server (${pkg.signals.slice(0, 3).join("; ")}). Add it to a client as ${snippet}, or rerun with --install to have repomcp start the published package (${l.cmd} ${l.args.join(" ")}) and serve it.`] }, ranBin: false };
  }
  if (!pkg.published) {
    return { surface: { ...base, executable: false, notes: [`${pkg.name} is an MCP server but its package is private or unversioned, so there is no published package to start, and no command in the checkout. Build it from source, then add it to a client.`] }, ranBin: false };
  }
  hints.push(`${fallback ? "The checkout's own binary did not start. " : ""}--install runs the published package ${pkg.name} through ${l.cmd} (code fetched from the registry, which may differ from this checkout). Only use it on packages you trust.`);
  const s = await mcpSurface(l.cmd, pkg.bin ?? pkg.name, source, opts, "stdio", pkg.dir, { cmd: l.cmd, args: l.args, env: pkg.env });
  if (s) {
    s.notes.push(`Started from the published package (${l.cmd} ${l.args.join(" ")}), not from this checkout.`);
    return { surface: s, ranBin: true };
  }
  const withEnv = Object.keys(pkg.env).length ? ` It may need ${Object.keys(pkg.env).join(", ")} in the environment to start.` : "";
  return { surface: { ...base, executable: false, notes: [`${l.cmd} ${l.args.join(" ")} did not list any tools (no registry access, or it needs credentials/a browser to start).${withEnv} Add it to a client as ${snippet}.`] }, ranBin: true };
}
