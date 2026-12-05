import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cacheGet, cachePut, dirFingerprint } from "../cache.js";
import { childEnv, installEnv, runEnv } from "../adapters/cli-crawler.js";
import type { RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import type { Surface } from "./types.js";

type Rpc = { id: number; method: string; params?: unknown };
type Reply = { result?: Record<string, unknown>; error?: { message?: string } };

/** How a repo's own MCP server is started: `<bin> --mcp` (the repo says so), plain `<bin>` on stdio (it depends on an MCP SDK), or not at all. */
export type McpMode = "flag" | "stdio";

const SDK_DEP = /@modelcontextprotocol\/sdk|["'\s]fastmcp\b|["'\s]mcp(?:\[[^\]]*\])?\s*(?:[>=<~!;"',]|$)|\brmcp\b|mark3labs\/mcp-go|modelcontextprotocol\/go-sdk/m;

export function declaresMcp(dir: string, bin: string): McpMode | undefined {
  try {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    if (readme.split(/\r?\n/).some((l) => l.includes("--mcp") && l.includes(bin))) return "flag";
  } catch {
    /* no readme */
  }
  for (const f of ["package.json", "pyproject.toml", "setup.cfg", "setup.py", "Cargo.toml", "go.mod"]) {
    try {
      if (SDK_DEP.test(readFileSync(join(dir, f), "utf8"))) return "stdio";
    } catch {
      /* no such manifest */
    }
  }
  return existsSync(join(dir, "server.json")) ? "flag" : undefined;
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

/** One long-lived stdio child, started on first use and reused by every call; killed after 30s idle so it never keeps the process alive. */
function mcpClient(bin: string, argv: string[], env: () => NodeJS.ProcessEnv) {
  let child: ReturnType<typeof spawn> | undefined;
  let ready: Promise<void> | undefined;
  let idle: NodeJS.Timeout | undefined;
  let nextId = 10;
  const waiting = new Map<number, (r: Reply) => void>();
  const stop = () => {
    clearTimeout(idle);
    child?.kill("SIGKILL");
    child = undefined;
    ready = undefined;
    for (const w of waiting.values()) w({ error: { message: "MCP server exited" } });
    waiting.clear();
  };
  process.once("exit", () => child?.kill("SIGKILL"));
  const send = (o: object) => child?.stdin?.write(`${JSON.stringify(o)}\n`);
  const request = (method: string, params: unknown, timeoutMs: number) =>
    new Promise<Reply>((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        stop();
        resolve({ error: { message: `${bin} did not answer within ${timeoutMs}ms` } });
      }, timeoutMs);
      waiting.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  const start = () => {
    const c = spawn(bin, argv, { stdio: ["pipe", "pipe", "ignore"], shell: false, env: env() });
    child = c;
    let buf = "";
    c.on("error", stop);
    c.on("close", () => child === c && stop());
    c.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try {
          const m = JSON.parse(line) as Reply & { id?: number };
          if (typeof m.id === "number") waiting.get(m.id)?.(m), waiting.delete(m.id);
        } catch {
          /* log noise */
        }
      }
    });
    c.unref();
    (c.stdin as unknown as { unref?: () => void }).unref?.();
    (c.stdout as unknown as { unref?: () => void }).unref?.();
    return request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "repomcp", version: "0" } }, 20_000).then((r) => {
      if (r.error) throw new Error(r.error.message ?? "MCP server did not initialize");
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
    });
  };
  return async (method: string, params: unknown, timeoutMs = 60_000): Promise<Reply> => {
    clearTimeout(idle);
    ready ??= start().catch((e) => {
      stop();
      throw e;
    });
    await ready;
    const r = await request(method, params, timeoutMs);
    idle = setTimeout(stop, 30_000);
    idle.unref();
    return r;
  };
}

/** A way to start a server that is not a binary of the checkout: the published package through npx/uvx, with the environment variables its README sets. */
export type McpLaunch = { cmd: string; args: string[]; env: Record<string, string> };

/** Serve a repo's own MCP server as-is: its tools, schemas and read/write hints, run through the binary the operator installed. */
export async function mcpSurface(bin: string, name: string, source: string, flags: { allowWrite?: boolean; dryRun?: boolean }, preferred: McpMode = "flag", srcDir?: string, launch?: McpLaunch, envHints: Record<string, string> = {}): Promise<Surface | undefined> {
  let replies: Map<number, Reply> | undefined;
  let mode: McpMode = launch ? "stdio" : preferred;
  const prefix = launch?.args ?? [];
  const placeholders = { ...envHints, ...(launch?.env ?? {}) };
  // Starting a Python or Node server just to list its tools costs seconds: the list is a function of the source tree and the installed binary.
  const cacheKey = srcDir ? `v2-${dirFingerprint(srcDir, [bin])}-${preferred}-${launch ? [bin, ...prefix].join(" ").replace(/[^\w@.=-]+/g, "_") : ""}.json` : undefined;
  const hit = cacheKey ? cacheGet("mcp-tools", cacheKey) : undefined;
  if (hit) {
    try {
      const c = JSON.parse(hit) as { mode: McpMode; tools: unknown[] };
      if (c.tools.length) {
        replies = new Map([[1, { result: { tools: c.tools } }]]);
        mode = c.mode;
      }
    } catch {
      /* corrupt entry: ask the server */
    }
  }
  // A registry manifest says "MCP server" but not how to start it: try the preferred way, then the other.
  // A server that refuses to start without its credentials (README: "env": {"API_TOKEN": ...}) is asked again with placeholders, which is enough to list its tools.
  const timeout = launch ? 60_000 : 8000;
  const withEnv = (extra: Record<string, string>) => ({ ...(launch ? installEnv() : childEnv()), ...extra });
  const attempts = ((launch ? ["stdio"] : [preferred, preferred === "flag" ? "stdio" : "flag"]) as McpMode[]).flatMap((m) => [{ m, env: {} as Record<string, string> }, ...(Object.keys(placeholders).length ? [{ m, env: placeholders }] : [])]);
  for (const { m, env } of replies ? [] : attempts) {
    try {
      // List with --allow-write so state-changing tools show up too; repomcp hides them unless the operator allows them.
      const r = await mcpSession(bin, m === "flag" ? ["--mcp", "--allow-write", "--dry-run"] : prefix, [{ id: 1, method: "tools/list" }], withEnv(env), timeout);
      if ((r.get(1)?.result?.tools as unknown[] | undefined)?.length) {
        replies = r;
        mode = m;
        break;
      }
    } catch {
      /* try the other way */
    }
  }
  if (!replies) return undefined;
  if (cacheKey && !hit) cachePut("mcp-tools", cacheKey, JSON.stringify({ mode, tools: replies.get(1)?.result?.tools ?? [] }));
  const listed = (replies.get(1)?.result?.tools ?? []) as { name: string; description?: string; inputSchema?: RepomcpTool["inputSchema"]; annotations?: RepomcpTool["annotations"] }[];
  if (!listed.length) return undefined;
  const tools: RepomcpTool[] = listed.map((t) => ({
    name: t.name,
    description: t.description ?? t.name.replace(/_/g, " "),
    inputSchema: t.inputSchema ?? { type: "object", properties: {} },
    mutates: t.annotations?.readOnlyHint !== true,
    annotations: t.annotations,
  }));
  const argv = mode === "flag" ? ["--mcp", ...(flags.allowWrite ? ["--allow-write"] : []), ...(flags.dryRun ? ["--dry-run"] : [])] : prefix;
  // Placeholders only fill what the operator has not set: real credentials win.
  const client = mcpClient(bin, argv, () => ({ ...placeholders, ...runEnv() }));
  const handlers: Record<string, ToolHandler> = {};
  for (const t of tools) {
    handlers[t.name] = async (args) => {
      const r = await client("tools/call", { name: t.name, arguments: args });
      if (r.error) throw new Error(r.error.message ?? "MCP error");
      const content = (r.result?.content ?? []) as { type: string; text?: string }[];
      const text = content.map((c) => c.text ?? "").join("\n");
      if (r.result?.isError) throw new Error(text || "tool failed");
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
