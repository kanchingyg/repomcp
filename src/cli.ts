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
import { AGENT_COMMANDS, runAgentCommand, USAGE } from "./agent/run.js";
import { initHarness } from "./harnesses.js";
import { introspectRepoFull } from "./introspect.js";
import { parseRemoteTarget, resolveRemoteTarget } from "./adapters/remote-target.js";
import { reexecWithProxy } from "./proxy.js";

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
        process.stdout.write(USAGE);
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

    if (!argv.includes("--mcp") && !argv.includes("--legacy") && argv[0] && !argv[0].startsWith("-") && !["wrap", "embed", "init"].includes(argv[0])) {
        await runAgentCommand(["inspect", ...argv]);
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
if (isMain) {
    const sub = process.argv.slice(2);
    if (sub[0] !== "test" && !reexecWithProxy(sub)) {
        void runCli(sub);
    }
}
