import { spawn } from "node:child_process";

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

/** True when this Node honors NODE_USE_ENV_PROXY for the built-in fetch (24.5+, 22.21+). */
export function nodeSupportsEnvProxy(version: string = process.versions.node): boolean {
    const [major, minor] = version.split(".").map((n) => parseInt(n, 10));
    if (major > 24) return true;
    if (major === 24) return minor >= 5;
    if (major === 22) return minor >= 21;
    return false;
}

/** Whether the process should re-exec itself so fetch() honors HTTPS_PROXY/HTTP_PROXY. */
export function needsProxyReexec(env: NodeJS.ProcessEnv = process.env, version: string = process.versions.node): boolean {
    if (env.NODE_USE_ENV_PROXY !== undefined || env.REPOMCP_NO_REEXEC) return false;
    if (!PROXY_VARS.some((k) => env[k])) return false;
    return nodeSupportsEnvProxy(version);
}

/**
 * Node's fetch ignores proxy env vars unless NODE_USE_ENV_PROXY=1. Re-exec once with it set
 * (stdio inherited, so stdio MCP keeps working) and mute the experimental warning.
 * Returns true when a child took over; the caller must stop.
 */
export function reexecWithProxy(argv: string[] = process.argv.slice(2)): boolean {
    if (!needsProxyReexec()) return false;
    const env = { ...process.env, NODE_USE_ENV_PROXY: "1", REPOMCP_NO_REEXEC: "1" };
    const child = spawn(process.execPath, ["--disable-warning=UNDICI-EHPA", ...process.execArgv, process.argv[1], ...argv], {
        stdio: "inherit",
        env,
    });
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
    child.on("exit", (code, signal) => {
        if (signal) process.kill(process.pid, signal);
        else process.exit(code ?? 0);
    });
    child.on("error", () => {
        // could not spawn: fall through to direct run
        process.env.REPOMCP_NO_REEXEC = "1";
    });
    return true;
}
