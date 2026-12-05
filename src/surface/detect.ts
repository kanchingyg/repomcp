import { existsSync, readFileSync, readdirSync, lstatSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { cliSurface, findDeclaredClis, installCli, isToolDirBinary, projectNames, readmeText, trustedBinary, type DeclaredCli } from "./cli.js";
import { declaresMcp, mcpSurface, type McpMode } from "./mcp.js";
import { loadSpecs, openApiSurface, type OpenApiDoc } from "./openapi.js";
import { refineSurface } from "./essence.js";
import { findStaticRoutes, routesSurface, type StaticRoute } from "./routes.js";
import { FIT_MIN, decide, isLegitSpecLocation, repoFacts, scoreCli, scoreRoutes, scoreSpec, type Candidate, type Facts } from "./rank.js";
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

type Entry = { cand: Candidate; spec?: OpenApiDoc; cli?: DeclaredCli; mcp?: McpMode; routes?: StaticRoute[] };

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
  const scoreClis = (f: Facts) => {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].cli) entries.splice(i, 1);
    for (const cli of declared) {
      const mcp = declaresMcp(cli.dir, cli.bin);
      const esc = cli.bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mentioned = (readme.match(new RegExp(`(?<![\\w-./])${esc}(?![\\w-])`, "g")) ?? []).length;
      const cand = scoreCli({ bin: cli.bin, relDir: relative(root, cli.dir), ownMcp: mcp, mentioned, hasSpec: strongSpec }, f);
      entries.push({ cand, cli, mcp });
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
      const compete = ranked.filter((e) => !e.cli || (!family.has(e.cli.manifest) && (family.add(e.cli.manifest), true)));
      const d = decide(compete.map((e) => e.cand));
      if (d.state === "clear") chosen = ranked.find((e) => e.cand === d.top);
      else if (d.state === "ambiguous") ambiguous = d.shortlist;
    }
    if (!chosen) break;
    surfaces.length = 0;
    const built = reuse.get(chosen) ?? (await buildSurface(chosen, root, opts, hints, opts.surface === "cli"));
    reuse.set(chosen, built);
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
    if (e === chosen || (e.spec && skipped.some((k) => k.source === rel(e.spec!)))) continue;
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
  if (primary?.kind === "mcp") {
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
    reason = `Command-line tool with ${primary.tools.length} commands.`;
  } else if (ambiguous) {
    kind = kindOfCandidate(ambiguous[0].kind);
    fit = false;
    reason = `Ambiguous: ${ambiguous.length} surfaces fit about equally (${ambiguous.map((c) => `${c.kind} ${c.source} ${c.score}`).join(", ")}). Pick one.`;
  } else if (surfaces[0]) {
    // The surface was chosen but serves nothing: say why, never claim a fit with 0 tools.
    kind = surfaces[0].kind === "mcp" ? "mcp" : surfaces[0].kind === "cli" ? "cli" : "api";
    fit = false;
    reason = `${surfaces[0].label} was found but serves nothing yet: ${hints.find((h) => h.startsWith("Install of")) ?? surfaces[0].notes[0] ?? "see the hints"}`;
    hints.push(...surfaces[0].notes);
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
  if (!chosen && !ambiguous) {
    for (const e of ranked.filter((x) => x.cand.score >= 25).slice(0, 2)) {
      hints.push(`Weak candidate, not served: ${e.cand.kind} ${e.cand.source} (score ${e.cand.score}${e.cand.signals.length ? `: ${e.cand.signals.slice(0, 2).join("; ")}` : ""}). Force it with ${e.cand.choose}.`);
    }
  }
  if (kind === "api" && primary?.kind === "routes") hints.push("Add an OpenAPI spec (openapi.json/yaml) to get exact parameters.");
  if (ambiguous) for (const c of ambiguous) hints.push(`${c.kind} ${c.source} (score ${c.score}${c.signals.length ? `: ${c.signals.slice(0, 2).join("; ")}` : ""}): add ${c.choose}`);

  return { root, kind, fit, reason, surfaces, primary, skipped, hints, candidates: ranked.slice(0, 5).map((e) => e.cand), ambiguous: Boolean(ambiguous), ...(ambiguous ? { shortlist: ambiguous } : {}) };
}

async function buildSurface(e: Entry, root: string, opts: DetectOptions, hints: string[], asCli: boolean): Promise<{ surface: Surface; ranBin: boolean }> {
  if (e.spec) return { surface: openApiSurface(e.spec, root, { baseUrl: opts.baseUrl, specUrl: opts.specUrl, fetchImpl: opts.fetchImpl }), ranBin: false };
  if (e.routes) return { surface: routesSurface(e.routes, { baseUrl: opts.baseUrl, fetchImpl: opts.fetchImpl }), ranBin: false };
  const cli = e.cli!;
  const where = relative(root, cli.manifest);
  let bin = trustedBinary(cli.bin, root);
  let installFailed = false;
  const install = () => {
    hints.push(`--install ran the repo's own build code for ${cli.bin} (${[...(cli.prepare ?? []), cli.install].map((c) => c.join(" ")).join(" && ")}). Only use it on repos you trust.`);
    const r = installCli(cli, root);
    if (!r.ok) {
      const lines = r.output.split("\n").map((l) => l.trim()).filter(Boolean);
      // The cause (a missing toolchain or tool) beats the generic "build failed" line cargo/npm print last.
      const cause = lines.find((l) => /(not found|requires|is required|missing|cannot find|could not find|no such|unknown option|install it)/i.test(l));
      hints.push(`Install of ${cli.bin} failed: ${(cause ?? [...lines].reverse().find((l) => /\b(error|failed)\b/i.test(l)) ?? lines[0] ?? "unknown error").slice(0, 300)}`);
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
  // A leftover install of the same name (an earlier failed or partial build) serves nothing: with --install, build it again once.
  if (opts.install && !installed && bin && !s.tools.length) {
    install();
    if (bin) s = await run();
  }
  if (!s.tools.length && !bin) s.notes.push(installFailed ? "The install failed (see the hint above), so nothing is served." : "Not installed, so nothing is served. Rerun with --install (runs the repo's build code), or install it first.");
  return { surface: s, ranBin: Boolean(bin) };
}
