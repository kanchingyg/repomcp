import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { childEnv, runEnv } from "../adapters/cli-crawler.js";
import type { RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import type { Surface } from "./types.js";

type Rpc = { id: number; method: string; params?: unknown };
type Reply = { result?: Record<string, unknown>; error?: { message?: string } };

/** Does the repo say it ships its own MCP server? A registry manifest (server.json) or a `<bin> --mcp` line in the README. */
export function declaresMcp(dir: string, bin: string): boolean {
  if (existsSync(join(dir, "server.json"))) return true;
  try {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    return readme.split(/\r?\n/).some((l) => l.includes("--mcp") && l.includes(bin));
  } catch {
    return false;
  }
}

/** One short-lived stdio session: initialize, send the requests, resolve with the replies by id, kill the child. */
export function mcpSession(bin: string, argv: string[], reqs: Rpc[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Map<number, Reply>> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { stdio: ["pipe", "pipe", "ignore"], shell: false, env });
    const replies = new Map<number, Reply>();
    let buf = "";
    let done = false;
    const end = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      err ? reject(err) : resolve(replies);
    };
    const timer = setTimeout(() => end(new Error(`${bin} --mcp did not answer within ${timeoutMs}ms`)), timeoutMs);
    child.on("error", end);
    child.on("close", () => end(replies.size ? undefined : new Error(`${bin} --mcp exited without answering`)));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try {
          const m = JSON.parse(line) as Reply & { id?: number };
          if (typeof m.id === "number") replies.set(m.id, m);
        } catch {
          /* log noise */
        }
        if (reqs.every((r) => replies.has(r.id))) end();
      }
    });
    const send = (o: object) => child.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "repomcp", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    for (const r of reqs) send({ jsonrpc: "2.0", ...r });
  });
}

/** Serve a repo's own MCP server as-is: its tools, schemas and read/write hints, run through the binary the operator installed. */
export async function mcpSurface(bin: string, name: string, source: string, flags: { allowWrite?: boolean; dryRun?: boolean }): Promise<Surface | undefined> {
  let replies: Map<number, Reply>;
  try {
    // List with --allow-write so state-changing tools show up too; repomcp hides them unless the operator allows them.
    replies = await mcpSession(bin, ["--mcp", "--allow-write", "--dry-run"], [{ id: 1, method: "tools/list" }], childEnv(), 5000);
  } catch {
    return undefined;
  }
  const listed = (replies.get(1)?.result?.tools ?? []) as { name: string; description?: string; inputSchema?: RepomcpTool["inputSchema"]; annotations?: RepomcpTool["annotations"] }[];
  if (!listed.length) return undefined;
  const tools: RepomcpTool[] = listed.map((t) => ({
    name: t.name,
    description: t.description ?? t.name.replace(/_/g, " "),
    inputSchema: t.inputSchema ?? { type: "object", properties: {} },
    mutates: t.annotations?.readOnlyHint !== true,
    annotations: t.annotations,
  }));
  const handlers: Record<string, ToolHandler> = {};
  for (const t of tools) {
    handlers[t.name] = async (args) => {
      const argv = ["--mcp", ...(flags.allowWrite ? ["--allow-write"] : []), ...(flags.dryRun ? ["--dry-run"] : [])];
      const r = (await mcpSession(bin, argv, [{ id: 1, method: "tools/call", params: { name: t.name, arguments: args } }], runEnv(), 60_000)).get(1);
      if (r?.error) throw new Error(r.error.message ?? "MCP error");
      const content = (r?.result?.content ?? []) as { type: string; text?: string }[];
      const text = content.map((c) => c.text ?? "").join("\n");
      if (r?.result?.isError) throw new Error(text || "tool failed");
      return text;
    };
  }
  return {
    kind: "mcp",
    source,
    label: `${name} (native MCP server)`,
    confidence: "high",
    executable: true,
    tools,
    handlers,
    notes: ["The repo ships its own MCP server; its tools are served unchanged."],
  };
}
