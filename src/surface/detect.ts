import { existsSync, readFileSync, readdirSync, lstatSync } from "node:fs";
import { join, relative } from "node:path";
import { HELPER_DIRS, cliSurface, findDeclaredClis, installCli, isToolDirBinary, trustedBinary } from "./cli.js";
import { declaresMcp, mcpSurface } from "./mcp.js";
import { loadSpecs, openApiSurface } from "./openapi.js";
import { refineSurface } from "./essence.js";
import { findStaticRoutes, routesSurface } from "./routes.js";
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

const PRODUCT_DIRS = new Set(["packages", "apps", "cmd", "cli", "bin", "crates", "src", "app"]);
const UI_EXT = /\.(tsx|jsx|vue|svelte|astro)$/i;
const UI_DEPS = ["react", "react-dom", "vue", "svelte", "@sveltejs/kit", "astro", "next", "nuxt", "solid-js", "@angular/core", "expo", "react-native", "electron", "@tauri-apps/api", "preact"];
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "target", ".wrangler", "vendor", "coverage"]);

type Signals = { uiFiles: number; uiDeps: string[]; libEntry?: string; uiTop: Set<string> };

function scanSignals(root: string): Signals {
  let uiFiles = 0;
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
  return { uiFiles, uiDeps, libEntry, uiTop };
}

/**
 * Decide what a repo is and which of its machine interfaces to serve.
 * Order of trust: OpenAPI spec > declared CLI > scanned routes. GUI apps without
 * a spec or CLI are not a fit: their routes are a backend for their own screens.
 */
export async function detectRepo(root: string, opts: DetectOptions = {}): Promise<Verdict> {
  const surfaces: Surface[] = [];
  const skipped: Verdict["skipped"] = [];
  const hints: string[] = [];
  const signals = scanSignals(root);
  let isApp = signals.uiFiles >= 15 || (signals.uiDeps.length > 0 && signals.uiFiles >= 5);

  const [spec, ...otherSpecs] = loadSpecs(root).filter((s) => s.operations.length);
  if (spec) surfaces.push(openApiSurface(spec, root, { baseUrl: opts.baseUrl, specUrl: opts.specUrl, fetchImpl: opts.fetchImpl }));
  for (const o of otherSpecs)
    skipped.push({ kind: "openapi", source: relative(root, o.file), why: `another spec (${o.operations.length} operations${o.title ? `, ${o.title}` : ""}); point repomcp at its folder to serve it` });

  for (const cli of findDeclaredClis(root)) {
    const where = relative(root, cli.manifest);
    // A spec wins, so do not run the CLI's --help (a slow interpreter start per subcommand) just to skip it.
    if (spec && opts.surface !== "cli" && !declaresMcp(cli.dir, cli.bin)) {
      skipped.push({ kind: "cli", source: `${cli.bin} (${cli.ecosystem} CLI) (${where})`, why: "a CLI next to an API spec usually wraps the same API; the spec is the precise contract (use --surface cli to serve it instead)" });
      continue;
    }
    // A GUI app's own repo verdict wins over a helper CLI in a side folder (extra/, tools/, a demo): that command is not the product.
    const parts = relative(root, cli.dir).split(/[\\/]/).filter(Boolean);
    if (isApp && parts.length && (parts.some((p) => HELPER_DIRS.has(p.toLowerCase())) || !PRODUCT_DIRS.has(parts[0].toLowerCase())) && !declaresMcp(cli.dir, cli.bin)) {
      skipped.push({ kind: "cli", source: `${cli.bin} (${cli.ecosystem} CLI) (${where})`, why: "a helper command inside a GUI app's repo, not the app's interface" });
      continue;
    }
    // One CLI is served; crawling every other bin of the repo (helper scripts, tools) only costs time. A native MCP server is still looked at.
    if (surfaces.some((s) => (s.kind === "cli" || s.kind === "mcp") && (s.tools.length || !s.executable)) && !declaresMcp(cli.dir, cli.bin)) {
      skipped.push({ kind: "cli", source: `${cli.bin} (${cli.ecosystem} CLI) (${where})`, why: "another CLI of this repo is served first (use --path to serve this one)" });
      continue;
    }
    let bin = trustedBinary(cli.bin, root);
    // A same-named command that is not in a tool dir may be a different project's (a Python `yq` for a Go `yq`): --install builds the repo's own.
    if (opts.install && (!bin || !isToolDirBinary(bin))) {
      hints.push(`--install ran the repo's own build code for ${cli.bin} (${[...(cli.prepare ?? []), cli.install].map((c) => c.join(" ")).join(" && ")}). Only use it on repos you trust.`);
      const r = installCli(cli, root);
      if (!r.ok) hints.push(`Install of ${cli.bin} failed: ${r.output.split("\n").filter(Boolean).pop() ?? "unknown error"}`);
      bin = trustedBinary(cli.bin, root);
    }
    const ownMcp = declaresMcp(cli.dir, cli.bin);
    if (!bin && ownMcp) hints.push(`${cli.bin} ships its own MCP server; with --install repomcp serves it as is.`);
    const mcp = bin && ownMcp && opts.surface !== "cli" ? await mcpSurface(bin, cli.bin, where, opts, ownMcp, cli.dir) : undefined;
    surfaces.push(mcp ?? (await cliSurface(cli, root)));
  }

  if (!surfaces.some((s) => s.kind === "openapi")) {
    const routes = opts.surface === "routes" || isApp || !surfaces.length ? await findStaticRoutes(root) : [];
    // A backend that lives apart from the UI code is an API in its own right, not the UI's plumbing.
    if (isApp && routes.length >= 3 && routes.every((r) => !signals.uiTop.has(r.file.split("/")[0]))) isApp = false;
    if (routes.length && (opts.surface === "routes" || !isApp)) surfaces.push(routesSurface(routes, { baseUrl: opts.baseUrl, fetchImpl: opts.fetchImpl }));
    else if (routes.length) skipped.push({ kind: "routes", source: `${routes.length} routes`, why: "backend for the app's own screens, not a public interface (force with --surface routes)" });
  }

  surfaces.forEach(refineSurface);

  const pick = (k: SurfaceKind) => surfaces.find((s) => s.kind === k && (s.tools.length > 0 || !s.executable));
  let primary: Surface | undefined;
  if (opts.surface) primary = surfaces.find((s) => s.kind === opts.surface);
  else primary = pick("mcp") ?? pick("openapi") ?? surfaces.find((s) => s.kind === "cli" && s.tools.length) ?? pick("cli") ?? pick("routes");

  for (const s of surfaces) {
    if (s === primary) continue;
    const why =
      primary?.kind === "openapi" && s.kind === "cli"
        ? "a CLI next to an API spec usually wraps the same API; the spec is the precise contract (use --surface cli to serve it instead)"
        : `not the primary surface (use --surface ${s.kind})`;
    skipped.push({ kind: s.kind, source: s.kind === "cli" ? `${s.label} (${s.source})` : s.source, why });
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
    reason = primary.tools.length ? `Command-line tool with ${primary.tools.length} commands.` : "Command-line tool, not installed yet.";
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

  if (primary && !primary.executable) hints.push(...primary.notes);
  if (kind === "api" && primary?.kind === "routes") hints.push("Add an OpenAPI spec (openapi.json/yaml) to get exact parameters.");

  return { root, kind, fit, reason, surfaces, primary, skipped, hints };
}
