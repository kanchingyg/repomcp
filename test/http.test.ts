import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as V2Client, StreamableHTTPClientTransport as V2Transport } from "@modelcontextprotocol/client";
import { resetLoopBreaker, type McpOptions } from "../src/bridge.js";
import { createHttpHandler, isLoopbackHost, originAllowed, startHttp, tokenMatches } from "../src/http.js";

const mcp: McpOptions = {
  tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }],
  handlers: { echo: (a) => ({ said: a.msg }), slow: () => new Promise(() => {}) },
  instructions: "test server",
};
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

let open: Server[] = [];
async function up(o: Partial<Parameters<typeof startHttp>[0]> = {}) {
  const { server, port } = await startHttp({ mcp, host: "127.0.0.1", port: 0, ...o });
  open.push(server);
  return `http://127.0.0.1:${port}/mcp`;
}
afterAll(() => open.forEach((s) => s.close()));

describe("loopback server without a token", () => {
  let url: string;
  beforeAll(async () => {
    url = await up();
  });
  it("legacy handshake, tools/list, tools/call (no session id minted)", async () => {
    resetLoopBreaker();
    const init = await post(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const j: any = await init.json();
    expect(j.result.protocolVersion).toBe("2025-06-18");
    expect((await post(url, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list: any = await (await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" })).json();
    expect(list.result.tools[0].name).toBe("echo");
    const call: any = await (await post(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { msg: "yo" } } })).json();
    expect(JSON.parse(call.result.content[0].text)).toEqual({ said: "yo" });
  });
  it("modern request needs matching headers (-32020 otherwise) and works when they match", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { msg: "m" }, _meta: META } };
    const good = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "echo" };
    const r = await post(url, body, good);
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).result.resultType).toBe("complete");
    for (const bad of [{ ...good, "mcp-name": "other" }, { ...good, "mcp-method": "tools/list" }, { ...good, "mcp-protocol-version": "2025-11-25" }]) {
      const b = await post(url, body, bad);
      expect(b.status).toBe(400);
      expect(((await b.json()) as any).error.code).toBe(-32020);
    }
    const noHeaders = await post(url, body);
    expect(noHeaders.status).toBe(400);
    const base64 = await post(url, body, { ...good, "mcp-name": `=?base64?${Buffer.from("echo").toString("base64")}?=` });
    expect(base64.status).toBe(200);
  });
  it("unsupported modern version gets 400 + -32022, unknown modern method 404 + -32601", async () => {
    const v = { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" };
    const r = await post(url, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: v } }, { "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error.code).toBe(-32022);
    const m = await post(url, { jsonrpc: "2.0", id: 1, method: "nope", params: { _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "nope" });
    expect(m.status).toBe(404);
  });
  it("GET and DELETE answer 405, other paths 404, bad JSON 400, batches 400", async () => {
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(405);
    expect((await fetch(url.replace("/mcp", "/other"), { method: "POST" })).status).toBe(404);
    expect((await post(url, "{nope")).status).toBe(400);
    expect((await post(url, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).status).toBe(400);
  });
  it("rejects a foreign browser Origin with 403 and accepts a loopback one", async () => {
    expect((await post(url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post(url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "http://localhost:3000" })).status).toBe(200);
  });
  it("caps the body size (413) even when no content-length is declared", async () => {
    const small = await up({ maxBodyBytes: 200 });
    const r = await post(small, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { msg: "x".repeat(500) } } }));
    expect(r.status).toBe(413);
  });
  it("times a hung tool out with a JSON-RPC error", async () => {
    const quick = await up({ requestTimeoutMs: 50, mcp: { ...mcp, tools: [...mcp.tools, { name: "slow", description: "", inputSchema: { type: "object" } }] } });
    const r: any = await (await post(quick, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "slow" } })).json();
    expect(r.error.message).toMatch(/timed out/);
  });
});

describe("token auth", () => {
  it("refuses to be built for a non-loopback host without a token", () => {
    expect(() => createHttpHandler({ mcp, host: "0.0.0.0" })).toThrow(/token/);
    expect(() => createHttpHandler({ mcp, host: "0.0.0.0", token: "t" })).not.toThrow();
  });
  it("requires the right bearer token", async () => {
    const url = await up({ token: "s3cret-token" });
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const none = await post(url, body);
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/Bearer/);
    expect((await post(url, body, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(url, body, { authorization: "Bearer s3cret-token-extra" })).status).toBe(401);
    expect((await post(url, body, { authorization: "Bearer s3cret-token" })).status).toBe(200);
  });
  it("helpers", () => {
    expect(tokenMatches("a", "a")).toBe(true);
    expect(tokenMatches("a", "b")).toBe(false);
    expect(tokenMatches(undefined, "b")).toBe(false);
    expect(isLoopbackHost("127.0.0.1") && isLoopbackHost("localhost") && isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0") || isLoopbackHost("example.com")).toBe(false);
    expect(originAllowed("https://x.test", "x.test", false)).toBe(true);
    expect(originAllowed("https://evil.test", "x.test", false)).toBe(false);
    expect(originAllowed("null", "x.test", false)).toBe(false);
    expect(originAllowed("https://app.test", "x.test", false, ["https://app.test"])).toBe(true);
  });
});

describe("official SDK clients (conformance)", () => {
  it("v1 SDK (legacy era) connects, lists and calls", async () => {
    const url = await up({ token: "tok" });
    const c = new V1Client({ name: "v1", version: "1" });
    await c.connect(new V1Transport(new URL(url), { requestInit: { headers: { authorization: "Bearer tok" } } }));
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(["echo"]);
    const r: any = await c.callTool({ name: "echo", arguments: { msg: "v1" } });
    expect(r.content[0].text).toContain("v1");
    await c.close();
  });
  it("v2 SDK 2.4 (still opens with initialize 2025-11-25 on the wire) connects, lists and calls", async () => {
    resetLoopBreaker();
    const url = await up({ token: "tok" });
    const c = new V2Client({ name: "v2", version: "1" });
    await c.connect(new V2Transport(new URL(url), { requestInit: { headers: { authorization: "Bearer tok" } } }));
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(["echo"]);
    const r: any = await c.callTool({ name: "echo", arguments: { msg: "v2" } });
    expect(r.content[0].text).toContain("v2");
    await c.close();
  });
});
