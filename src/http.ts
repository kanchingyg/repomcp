import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { handleRpc, LEGACY_VERSIONS, MODERN_VERSIONS, PROTOCOL_META, type JsonRpcMessage, type JsonRpcResponse, type McpOptions } from "./bridge.js";

export const MCP_PATH = "/mcp";
export const MAX_BODY_BYTES = 1_000_000;
export const REQUEST_TIMEOUT_MS = 60_000;

export type HttpOptions = {
  mcp: McpOptions;
  host?: string;
  port?: number;
  /** Required unless the host is loopback. Compared in constant time. */
  token?: string;
  /** Extra browser origins allowed besides same-host ones. */
  allowOrigins?: string[];
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
};

export function isLoopbackHost(host: string): boolean {
  return /^(localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(host);
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

const digest = (s: string) => createHash("sha256").update(s).digest();
/** Constant-time compare (hash first so lengths do not leak). */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  return given !== undefined && timingSafeEqual(digest(given), digest(expected));
}

/** Browsers must not talk to a local server from another site (DNS rebinding). No Origin = not a browser = fine. */
export function originAllowed(origin: string | undefined, hostHeader: string | undefined, loopbackBind: boolean, extra: string[] = []): boolean {
  if (origin === undefined) return true;
  if (extra.includes(origin)) return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  return loopbackBind ? isLoopbackHost(u.hostname) : u.host === hostHeader;
}

const decodeName = (v: string) => (v.startsWith("=?base64?") && v.endsWith("?=") ? Buffer.from(v.slice(9, -2), "base64").toString("utf8") : v);

type Rejection = { status: number; code: number; message: string; data?: unknown };

/** Header/body consistency per the 2026-07-28 transport; legacy requests only need a known MCP-Protocol-Version if one is sent. */
export function validateHeaders(headers: IncomingMessage["headers"], msg: JsonRpcMessage): Rejection | null {
  const one = (n: string) => {
    const v = headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const hv = one("mcp-protocol-version");
  const meta = msg.params?._meta?.[PROTOCOL_META];
  if (meta !== undefined) {
    if (hv !== meta) return { status: 400, code: -32020, message: "Header mismatch: MCP-Protocol-Version is missing or differs from _meta" };
    if (one("mcp-method") !== msg.method) return { status: 400, code: -32020, message: "Header mismatch: Mcp-Method is missing or differs from the body method" };
    if (msg.method === "tools/call") {
      const name = one("mcp-name");
      if (name === undefined || decodeName(name) !== msg.params?.name) return { status: 400, code: -32020, message: "Header mismatch: Mcp-Name is missing or differs from params.name" };
    }
    return null;
  }
  if (hv === undefined) return null; // older clients (before 2025-06-18) send no version header
  if (MODERN_VERSIONS.includes(hv)) return { status: 400, code: -32020, message: `Header mismatch: MCP-Protocol-Version ${hv} needs _meta in the body` };
  if (!LEGACY_VERSIONS.includes(hv)) return { status: 400, code: -32022, message: "Unsupported protocol version", data: { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: hv } };
  return null;
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { ...(text ? { "content-type": "application/json" } : {}), "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  res.end(text);
}
const rpcError = (status: number, code: number, message: string, data?: unknown) => ({ status, body: { jsonrpc: "2.0", id: null, error: { code, message, ...(data !== undefined ? { data } : {}) } } });

async function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > max) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Pure request handler: testable without opening a port. */
export function createHttpHandler(o: HttpOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const loopback = isLoopbackHost(o.host ?? "127.0.0.1");
  const max = o.maxBodyBytes ?? MAX_BODY_BYTES;
  const limit = o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  if (!loopback && !o.token) throw new Error("Refusing to serve a non-loopback host without a token.");
  return async (req, res) => {
    try {
      if (new URL(req.url ?? "/", "http://x").pathname !== MCP_PATH) return send(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
      if (!originAllowed(req.headers.origin, req.headers.host, loopback, o.allowOrigins)) return send(res, 403, rpcError(403, -32600, "Origin not allowed").body);
      if (o.token) {
        const m = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ""));
        if (!tokenMatches(m?.[1], o.token)) return send(res, 401, { error: "Unauthorized" }, { "www-authenticate": "Bearer" });
      }
      // Servers without sessions or a GET stream answer 405 (spec 2026-07-28, backward compatibility).
      if (req.method !== "POST") return send(res, 405, { error: "POST only" }, { allow: "POST" });
      const raw = await readBody(req, max);
      if (raw === null) {
        res.setHeader("connection", "close");
        return send(res, 413, rpcError(413, -32600, "Request body too large").body);
      }
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(raw) as JsonRpcMessage;
      } catch {
        return send(res, 400, rpcError(400, -32700, "Parse error").body);
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return send(res, 400, rpcError(400, -32600, "Send one JSON-RPC message per POST").body);
      if (typeof msg.method !== "string" || msg.id === undefined) return send(res, 202); // notification or client response
      const bad = validateHeaders(req.headers, msg);
      if (bad) return send(res, bad.status, { jsonrpc: "2.0", id: msg.id, error: { code: bad.code, message: bad.message, ...(bad.data !== undefined ? { data: bad.data } : {}) } });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<JsonRpcResponse>((resolve) => {
        timer = setTimeout(() => resolve({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: "Request timed out" } }), limit);
      });
      const out = (await Promise.race([handleRpc(msg, o.mcp), timeout]).finally(() => clearTimeout(timer))) as JsonRpcResponse;
      const code = out.error?.code;
      const modern = msg.params?._meta?.[PROTOCOL_META] !== undefined;
      const status = code === -32022 || code === -32020 || code === -32021 ? 400 : code === -32601 && modern ? 404 : 200;
      send(res, status, out);
    } catch {
      if (!res.headersSent) send(res, 500, rpcError(500, -32603, "Internal error").body);
    }
  };
}

/** Listen. Resolves with the server and the port actually bound. */
export function startHttp(o: HttpOptions): Promise<{ server: Server; port: number }> {
  const server = createServer(createHttpHandler(o));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 8787, o.host ?? "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}
