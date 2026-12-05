#!/usr/bin/env node
import { AGENT_COMMANDS, runAgentCommand, USAGE } from "./agent/run.js";
import { reexecWithProxy } from "./proxy.js";

export async function runCli(argv: string[]): Promise<void> {
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
        process.stdout.write(USAGE);
        return;
    }

    try {
        if (AGENT_COMMANDS.has(argv[0])) {
            await runAgentCommand(argv);
        } else if (argv.includes("--mcp")) {
            const first = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;
            await runAgentCommand(["serve", first ?? ".", ...argv.filter((a) => a !== first && a !== "--mcp")]);
        } else if (!argv[0].startsWith("-")) {
            await runAgentCommand(["inspect", ...argv]);
        } else {
            process.stderr.write(USAGE);
            process.exitCode = 1;
        }
    } catch (e) {
        process.stderr.write(`repomcp: ${(e as Error).message}\n`);
        process.exitCode = 1;
    }
}

const isMain =
    process.argv[1]?.includes("cli") || process.argv[1]?.endsWith("repomcp");
if (isMain) {
    const sub = process.argv.slice(2);
    if (sub[0] !== "test" && !reexecWithProxy(sub)) {
        void runCli(sub);
    }
}
