import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { suggestNames } from "./agent/errors.js";
import type { ToolHandler } from "./adapters/types.js";
import type { RepomcpTool } from "./types.js";
export type { JsonSchemaProperty, JsonSchema, ToolAnnotations, RepomcpTool } from "./types.js";
export type { ToolHandler } from "./adapters/types.js";

export type GuardOptions = { allowWrite?: boolean; dryRun?: boolean };

/** Modern (per-request _meta, stateless) and legacy (initialize handshake) protocol versions this server speaks. */
export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const PROTOCOL_META = "io.modelcontextprotocol/protocolVersion";
/** Max bytes of one stdio line before the peer is told off and the buffer dropped. */
export const MAX_LINE_BYTES = 4_000_000;
const DEFAULT_REPLY_CHARS = 60_000;

let cachedVersion: string | null = null;
/** Version from package.json (single source of truth). */
export function packageVersion(): string {
  if (cachedVersion) return cachedVersion;
  const here = dirname(fileURLToPath(import.meta.url));
  cachedVersion = "unknown";
  for (const file of ["package.json", "jsr.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(join(here, "..", file), "utf8")) as { version?: string };
      if (pkg.version) {
        cachedVersion = pkg.version;
        break;
      }
    } catch {
      continue;
    }
  }
  return cachedVersion;
}

let allowWrite = false;
let dryRun = false;
export function setGuards(opts: GuardOptions): void {
  if (opts.allowWrite !== undefined) allowWrite = Boolean(opts.allowWrite);
  if (opts.dryRun !== undefined) dryRun = Boolean(opts.dryRun);
}

export function guardMutatingTool(tool: RepomcpTool): { blocked: boolean; reason?: string } {
  if (!tool.mutates) return { blocked: false };
  if (dryRun) return { blocked: true, reason: `[dry-run] Would call mutating tool ${tool.name}; pass --allow-write and omit --dry-run to execute.` };
  if (!allowWrite) return { blocked: true, reason: "Read-only mode: pass --allow-write to enable mutating tools." };
  return { blocked: false };
}

function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
}

const LOOP_WINDOW_MS = 2000;
const loopState = { hash: "", count: 0, at: 0 };
export function resetLoopBreaker(): void {
  Object.assign(loopState, { hash: "", count: 0, at: 0 });
}
/** Blocks the 3rd identical call made within 2 seconds of the previous one; spaced-out polling is fine. */
export function checkLoopBreaker(toolName: string, args: unknown, now: number = Date.now()): string | null {
  const h = createHash("sha256").update(`${toolName}:${canonicalizeJson(args)}`).digest("hex");
  loopState.count = h === loopState.hash && now - loopState.at < LOOP_WINDOW_MS ? loopState.count + 1 : 1;
  Object.assign(loopState, { hash: h, at: now });
  return loopState.count >= 3 ? "LOOP_BREAKER: Identical tool call made 3 times in a row within seconds. Wait before polling again, or change the arguments." : null;
}

function secretValues(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) if (v && /(^REPOMCP_(AUTH|HEADERS|TOKEN)|KEY|TOKEN|SECRET|PASSWORD)/i.test(k)) out.push(v);
  try {
    if (env.REPOMCP_HEADERS) out.push(...Object.values(JSON.parse(env.REPOMCP_HEADERS) as Record<string, unknown>).map(String));
  } catch {
    /* not JSON */
  }
  return out.filter((s) => s.length >= 8);
}

const KEYED = /(["']?[\w-]*(?:api[_-]?key|token|password|secret)[\w-]*["']?\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}\]]+)/gi;

/** Masks key/value pairs (plain and JSON), bearer tokens, and the exact values of secrets in the environment. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = String(text)
    .replace(KEYED, (_m, k: string, v: string) => `${k}${/^["']/.test(v) ? `${v[0]}[REDACTED]${v[0]}` : "[REDACTED]"}`)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9]{20,}/g, "[REDACTED]");
  for (const s of secretValues(env)) out = out.split(s).join("[REDACTED]").split(JSON.stringify(s).slice(1, -1)).join("[REDACTED]");
  return out;
}

const MARK = "[...TRUNCATED BY REPOMCP...]";
/** Head 60% + tail 40%. */
export function truncateReply(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = Math.floor(max * 0.4) - MARK.length;
  return tail < 0 ? text.slice(0, max) : text.slice(0, head) + MARK + text.slice(-tail);
}

export function finalizeToolText(text: string, maxChars: number): string {
  return redactSecrets(truncateReply(String(text), maxChars));
}

export type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string; _meta?: Record<string, unknown> };
};
export type JsonRpcResponse = { jsonrpc: "2.0"; id: string | number | null; result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } };

export type McpOptions = {
  tools: RepomcpTool[];
  /** Subset shown by tools/list. Every tool in `tools` stays callable by name and through call_tool. */
  listedTools?: RepomcpTool[];
  handlers: Record<string, ToolHandler>;
  /** Max characters of one tool reply. */
  maxChars?: number;
  serverName?: string;
  instructions?: string;
};

/** Annotations the MCP spec does not already imply: read-only means no destructive/idempotent hints, and the rest drop their defaults. */
export function slimAnnotations(a?: RepomcpTool["annotations"]): RepomcpTool["annotations"] | undefined {
  if (!a) return undefined;
  if (a.readOnlyHint) return { readOnlyHint: true, ...(a.openWorldHint === false ? { openWorldHint: false } : {}) };
  const out: NonNullable<RepomcpTool["annotations"]> = {};
  if (a.destructiveHint === false) out.destructiveHint = false;
  if (a.idempotentHint) out.idempotentHint = true;
  if (a.openWorldHint === false) out.openWorldHint = false;
  return Object.keys(out).length ? out : undefined;
}

const toolResult = (text: string, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

async function callTool(params: NonNullable<JsonRpcMessage["params"]>, o: McpOptions): Promise<Record<string, unknown>> {
  const max = o.maxChars ?? DEFAULT_REPLY_CHARS;
  const names = o.tools.map((t) => t.name);
  let name = params.name ?? "";
  let args = (params.arguments ?? {}) as Record<string, unknown>;
  if (name === "call_tool") {
    const target = typeof args.name === "string" ? args.name : "";
    const inner = args.arguments;
    const innerOk = inner === undefined || (inner !== null && typeof inner === "object" && !Array.isArray(inner));
    if (!target || target === "call_tool" || !names.includes(target) || !innerOk) {
      const near = suggestNames(target, names);
      return toolResult(
        !target
          ? "call_tool needs a tool name."
          : target === "call_tool"
            ? "call_tool cannot call itself."
            : !names.includes(target)
              ? `Unknown tool: ${target}.${near.length ? ` Did you mean: ${near.join(", ")}?` : " Use search_tools to find the exact name."}`
              : "call_tool arguments must be an object.",
        true,
      );
    }
    name = target;
    args = (inner ?? {}) as Record<string, unknown>;
  }
  const tool = o.tools.find((t) => t.name === name);
  const handler = Object.hasOwn(o.handlers, name) ? o.handlers[name] : undefined;
  if (!tool || !handler) {
    const near = suggestNames(name, names);
    return toolResult(tool ? "no handler" : `Unknown tool: ${name}.${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`, true);
  }
  const loop = checkLoopBreaker(name, args);
  if (loop) return toolResult(loop, true);
  const guard = guardMutatingTool(tool);
  if (guard.blocked) return toolResult(guard.reason ?? "blocked", true);
  try {
    const result = await handler(args);
    return toolResult(finalizeToolText(typeof result === "string" ? result : JSON.stringify(result, null, 2), max));
  } catch (e) {
    return toolResult(finalizeToolText(String(e), max), true);
  }
}

/**
 * One JSON-RPC message in, one response out (null for notifications). Both stdio and HTTP use this.
 * Modern requests (per-request `_meta` protocol version) are served statelessly; `initialize` serves legacy clients.
 */
export async function handleRpc(msg: JsonRpcMessage, o: McpOptions): Promise<JsonRpcResponse | null> {
  const { method, params } = msg;
  const id = msg.id ?? null;
  const isRequest = msg.id !== undefined && typeof method === "string";
  if (!isRequest) return null;
  const ok = (result: Record<string, unknown>): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string, data?: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  const info = { name: o.serverName ?? "repomcp", version: packageVersion() };
  const requested = params?._meta?.[PROTOCOL_META];
  const modern = requested !== undefined;
  if (modern && !MODERN_VERSIONS.includes(String(requested))) {
    return fail(-32022, "Unsupported protocol version", { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested });
  }
  const done = (r: Record<string, unknown>) => ok(modern ? { resultType: "complete", ...r } : r);

  switch (method) {
    case "initialize": {
      const want = params?.protocolVersion;
      return ok({
        protocolVersion: typeof want === "string" && LEGACY_VERSIONS.includes(want) ? want : LEGACY_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: info,
        ...(o.instructions ? { instructions: o.instructions } : {}),
      });
    }
    case "server/discover":
      return ok({
        resultType: "complete",
        supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
        capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": info },
        ...(o.instructions ? { instructions: o.instructions } : {}),
      });
    case "ping":
      return done({});
    case "tools/list":
      return done({ tools: (o.listedTools ?? o.tools).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: slimAnnotations(t.annotations) })) });
    case "tools/call":
      if (!params || typeof params.name !== "string") return fail(-32602, "tools/call needs params.name");
      return done(await callTool(params, o));
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

/** Splits a stream into newline-delimited lines; a line over `max` chars without a newline is dropped and reported. */
export function lineSplitter(onLine: (line: string) => void, onOverflow: () => void, max = MAX_LINE_BYTES): (chunk: string) => void {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) onLine(line);
    }
    if (buffer.length > max) {
      buffer = "";
      onOverflow();
    }
  };
}

/** stdio transport: newline-delimited JSON-RPC on stdin/stdout. */
export function startMcpServer(o: McpOptions): void {
  const stdout = process.stdout.write.bind(process.stdout);
  // Anything else written to stdout (a stray console.log in a handler) would corrupt the stream.
  process.stdout.write = ((chunk: string | Uint8Array) => process.stderr.write(chunk)) as typeof process.stdout.write;
  const send = (r: JsonRpcResponse) => stdout(`${JSON.stringify(r)}\n`);
  process.stdin.setEncoding("utf8");
  process.stdin.on(
    "data",
    lineSplitter(
      (line) => {
        let msg: JsonRpcMessage;
        try {
          msg = JSON.parse(line) as JsonRpcMessage;
        } catch {
          return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
        void handleRpc(msg, o).then((r) => r && send(r));
      },
      () => send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message too large" } }),
    ),
  );
}
