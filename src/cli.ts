#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { crawlCliBinary, discoverFromRemote, discoverRepoAdapters } from "./adapters/index.js";
import {
    createDashScopeUpstream,
    setGuards,
    startEmbedServer,
    startMcpServer,
} from "./bridge.js";
import { buildCatalog, type ToolsMode } from "./catalog.js";
import { extractDocumentedScripts, discoverReadmeTools } from "./readme-tools.js";
import { initHarness } from "./harnesses.js";
import { introspectRepoFull } from "./introspect.js";
import { parseRemoteTarget, resolveRemoteTarget } from "./adapters/remote-target.js";
import { detectRepo } from "./surface/detect.js";
import { buildToolset, serve, verdictReport, type ServeOptions } from "./surface/serve.js";
import type { SurfaceKind } from "./surface/types.js";
import { reexecWithProxy } from "./proxy.js";

const AGENT_COMMANDS = new Set(["inspect", "tools", "call", "serve"]);

const USAGE = `repomcp: turn a repo's machine interface (OpenAPI spec, CLI, HTTP routes) into MCP tools.

  repomcp inspect <target> [--json]          what the repo is, which surface fits, its tools
  repomcp tools <target>                      tool list as JSON
  repomcp call <target> <tool> ['{json}']     run one tool, print JSON result
  repomcp serve <target>                      stdio MCP server (same as <target> --mcp)

<target>: a path, github:owner/repo, https://github.com/owner/repo, or an https URL to an OpenAPI spec.
Flags: --base-url URL  --surface openapi|cli|routes  --install  --allow-write  --dry-run
       --include 'glob,glob'  --exclude 'glob,glob'  --legacy (old all-adapters pipeline)
Env:   REPOMCP_AUTH, REPOMCP_AUTH_<SCHEME>, REPOMCP_HEADERS='{"X-Key":"..."}', REPOMCP_BASE_URL
`;

/** Local path or remote target to a directory, plus a default base URL for spec URLs. */
async function resolveTarget(arg: string | undefined): Promise<{ root: string; baseUrl?: string }> {
    if (!arg || arg.startsWith("-")) return { root: process.cwd() };
    const local = resolveRepoRootFromArg(arg);
    if (local) return { root: local };
    if (!looksLikeRemoteTarget(arg)) throw new Error(`Not a directory or remote target: ${arg}`);
    const r = await resolveRemoteTarget(arg);
    return { root: r.localPath, baseUrl: r.kind === "openapi-url" ? new URL(arg).origin : undefined };
}

function serveOptions(argv: string[], defaultBase?: string): ServeOptions {
    const list = (f: string) => flagValue(argv, f)?.split(",").map((x) => x.trim()).filter(Boolean);
    return {
        baseUrl: flagValue(argv, "--base-url") ?? defaultBase,
        surface: flagValue(argv, "--surface") as SurfaceKind | undefined,
        install: argv.includes("--install"),
        allowWrite: argv.includes("--allow-write"),
        dryRun: argv.includes("--dry-run"),
        include: list("--include"),
        exclude: list("--exclude"),
    };
}

function printJson(v: unknown): void {
    process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
}

async function runAgentCommand(argv: string[]): Promise<void> {
    const [cmd, targetArg, ...rest] = argv;
    const { root, baseUrl } = await resolveTarget(targetArg);
    const opts = serveOptions(rest, baseUrl);
    if (cmd === "serve") {
        const v = await serve(root, opts);
        if (!v.primary || v.primary.tools.length === 0) {
            process.stderr.write(`repomcp: nothing to serve. ${v.reason}\n${v.hints.join("\n")}\n`);
            process.exitCode = 2;
        }
        return;
    }
    const v = await detectRepo(root, opts);
    if (cmd === "inspect") {
        const report = verdictReport(v, opts);
        if (rest.includes("--json") || !process.stdout.isTTY) return printJson(report);
        const p = v.primary;
        process.stdout.write(`${v.root}\nkind: ${v.kind}   fit: ${v.fit ? "yes" : "no"}\n${v.reason}\n`);
        if (p) process.stdout.write(`\nserving: ${p.label} from ${p.source} (${p.tools.length} tools${p.executable ? "" : ", not executable yet"})\n`);
        for (const t of (report.tools as { name: string; mutates: boolean; description: string }[]).slice(0, 80))
            process.stdout.write(`  ${t.mutates ? "w" : " "} ${t.name.padEnd(34)} ${t.description.slice(0, 90)}\n`);
        for (const s of v.skipped) process.stdout.write(`\nskipped ${s.kind} (${s.source}): ${s.why}`);
        for (const h of v.hints) process.stdout.write(`\nhint: ${h}`);
        process.stdout.write("\n");
        return;
    }
    if (cmd === "tools") return printJson(verdictReport(v, opts).tools);
    // call
    const [toolName, rawArgs] = rest.filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1].startsWith("--") && !all[i - 1].includes("=") && ["--base-url", "--surface", "--include", "--exclude"].includes(all[i - 1])));
    if (!v.primary || !toolName) {
        process.stderr.write(v.primary ? "Usage: repomcp call <target> <tool> ['{json args}']\n" : `repomcp: nothing to call. ${v.reason}\n`);
        process.exitCode = 2;
        return;
    }
    const ts = buildToolset(v.primary, { ...opts, allowWrite: true });
    const tool = ts.all.find((t) => t.name === toolName);
    if (!tool) {
        process.stderr.write(`repomcp: no tool "${toolName}". Run: repomcp tools ${targetArg ?? "."}\n`);
        process.exitCode = 2;
        return;
    }
    if (tool.mutates && !opts.allowWrite) {
        process.stderr.write(`repomcp: "${toolName}" changes state; pass --allow-write to run it.\n`);
        process.exitCode = 3;
        return;
    }
    const args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    printJson(await ts.handlers[toolName](args));
}

function looksLikeRemoteTarget(arg: string): boolean {
    const trimmed = arg.trim();
    if (trimmed.toLowerCase().startsWith("github:")) return true;
    if (/^https?:\/\//i.test(trimmed)) return true;
    const parsed = parseRemoteTarget(trimmed);
    return parsed.kind === "github" || parsed.kind === "openapi-url";
}

function resolveRepoRootFromArg(arg: string): string | null {
    const abs = resolve(arg);
    if (!existsSync(abs)) return null;
    const st = statSync(abs);
    if (st.isDirectory()) return abs;
    return null;
}

async function startMcpForRoot(
    repoRoot: string,
    argv: string[],
): Promise<void> {
    setGuards({
        allowWrite: argv.includes("--allow-write"),
        dryRun: argv.includes("--dry-run"),
    });
    const discovery = await introspectRepoFull(repoRoot, {
        allowWrite: argv.includes("--allow-write"),
        baseUrl: flagValue(argv, "--base-url"),
    });
    const catalog = buildCatalog(discovery, {
        allowWrite: argv.includes("--allow-write"),
        mode: parseToolsMode(argv),
        limit: parseIntFlag(argv, "--max-tools"),
        hasBaseUrl: Boolean(flagValue(argv, "--base-url")),
        context: { documentedScripts: extractDocumentedScripts(discoverReadmeTools(repoRoot).commands) },
    });
    startMcpServer({ repoRoot, tools: catalog.all, listedTools: catalog.listed, handlers: catalog.handlers });
}

function flagValue(argv: string[], flag: string): string | undefined {
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
}

/** Executes `parseToolsMode` to read `--tools all|curated` (default curated). */
export function parseToolsMode(argv: string[]): ToolsMode {
    const v = flagValue(argv, "--tools");
    return v === "all" ? "all" : "curated";
}

function parseIntFlag(argv: string[], flag: string): number | undefined {
    const v = flagValue(argv, flag);
    const n = v === undefined ? NaN : parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

export async function runCli(argv: string[]): Promise<void> {
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
        process.stderr.write(USAGE);
        return;
    }

    if (AGENT_COMMANDS.has(argv[0])) {
        try {
            await runAgentCommand(argv);
        } catch (e) {
            process.stderr.write(`repomcp: ${(e as Error).message}\n`);
            process.exitCode = 1;
        }
        return;
    }

    if (argv.includes("--mcp") && argv[0] !== "wrap" && !argv.includes("--legacy")) {
        const first = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;
        await runAgentCommand(["serve", first ?? ".", ...argv.filter((a) => a !== first)]);
        return;
    }

    if (argv.includes("--mcp") && argv[0] !== "wrap") {
        const pathArg = argv[0] && !argv[0].startsWith("-") ? resolveRepoRootFromArg(argv[0]) : null;
        await startMcpForRoot(pathArg ?? process.cwd(), argv);
        return;
    }

    if (argv[0] === "wrap") {
        const binary = argv[1];
        if (!binary) {
            process.stderr.write("Usage: repomcp wrap <binary> [--depth N] [--mcp]\n");
            process.exitCode = 1;
            return;
        }
        const depthIdx = argv.indexOf("--depth");
        const depth =
            depthIdx >= 0 ? parseInt(argv[depthIdx + 1] ?? "2", 10) : undefined;
        setGuards({
            allowWrite: argv.includes("--allow-write"),
            dryRun: argv.includes("--dry-run"),
        });
        const discovery = await crawlCliBinary(binary, { depth });
        if (argv.includes("--mcp")) {
            startMcpServer({ tools: discovery.tools, handlers: discovery.handlers });
            return;
        }
        process.stdout.write(`${discovery.tools.length} tools\n`);
        return;
    }

    if (argv[0] === "embed" || argv.includes("embed")) {
        const portIdx = argv.indexOf("--port");
        const port = portIdx >= 0 ? parseInt(argv[portIdx + 1], 10) : 11435;
        startEmbedServer({
            port,
            repoRoot: process.cwd(),
            upstream: createDashScopeUpstream(),
            defaultModel: "text-embedding-v3",
        });
        return;
    }

    if (argv[0] === "init" || argv.includes("init")) {
        const targetIdx = argv.indexOf("--target");
        const target = targetIdx >= 0 ? argv[targetIdx + 1] : "all";
        const repoRoot = process.cwd();
        const discovery = await discoverRepoAdapters(repoRoot);
        const tools = buildCatalog(discovery, { mode: parseToolsMode(argv) }).listed;
        initHarness(target ?? "all", {
            repoRoot,
            serverName: "repomcp",
            command: "npx",
            args: ["-y", "repomcp"],
            tools,
        });
        return;
    }

    const first = argv[0];
    if (first && looksLikeRemoteTarget(first)) {
        const { root, kind } = await discoverFromRemote(first);
        if (argv.includes("--mcp")) {
            await startMcpForRoot(root, argv);
            return;
        }
        process.stdout.write(`${root}\n`);
        if (kind) process.stderr.write(`kind: ${kind}\n`);
        return;
    }

    const localRoot = first ? resolveRepoRootFromArg(first) : null;
    if (localRoot) {
        if (argv.includes("--mcp")) {
            await startMcpForRoot(localRoot, argv);
            return;
        }
        const discovery = await discoverRepoAdapters(localRoot);
        const catalog = buildCatalog(discovery, { mode: parseToolsMode(argv) });
        process.stdout.write(`${localRoot}\n${catalog.all.length} tools (${catalog.listed.length} listed by default)\n`);
        return;
    }

    process.stderr.write(`Unknown target or path: ${first ?? ""}\n`);
    process.exitCode = 1;
}

const isMain =
    process.argv[1]?.includes("cli") || process.argv[1]?.endsWith("repomcp");
if (isMain && process.argv.length > 2) {
    const sub = process.argv.slice(2);
    if (sub[0] !== "test" && !reexecWithProxy(sub)) {
        void runCli(sub);
    }
}
