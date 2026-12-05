import { describe, expect, it } from "vitest";
import { checkLoopBreaker, guardMutatingTool, handleRpc, lineSplitter, redactSecrets, resetLoopBreaker, setGuards, type McpOptions } from "../src/bridge.js";

const tool = (name: string, mutates = false) => ({ name, description: name, inputSchema: { type: "object" }, mutates });
const opts = (handlers: McpOptions["handlers"] = {}): McpOptions => ({ tools: [tool("echo"), tool("del", true)], handlers: { echo: (a) => a, del: () => "deleted", ...handlers }, instructions: "hi" });
const req = (method: string, params?: any, id: number | string = 1) => ({ jsonrpc: "2.0" as const, id, method, params });
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

describe("protocol negotiation", () => {
  it("echoes a legacy version the server supports and falls back to the newest legacy one", async () => {
    const a = await handleRpc(req("initialize", { protocolVersion: "2025-03-26" }), opts());
    expect(a?.result?.protocolVersion).toBe("2025-03-26");
    const b = await handleRpc(req("initialize", { protocolVersion: "1999-01-01" }), opts());
    expect(b?.result?.protocolVersion).toBe("2025-11-25");
    expect(b?.result?.instructions).toBe("hi");
  });
  it("server/discover lists versions and tools capability", async () => {
    const r = await handleRpc(req("server/discover", { _meta: META }), opts());
    expect(r?.result?.supportedVersions).toContain("2026-07-28");
    expect(r?.result?.capabilities).toEqual({ tools: {} });
    expect(r?.result?.resultType).toBe("complete");
  });
  it("rejects an unknown modern version with -32022 and the supported list", async () => {
    const r = await handleRpc(req("tools/list", { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } }), opts());
    expect(r?.error?.code).toBe(-32022);
    expect((r?.error?.data as any).supported).toContain("2026-07-28");
  });
  it("marks modern results complete and leaves legacy results untouched", async () => {
    expect((await handleRpc(req("tools/list", { _meta: META }), opts()))?.result?.resultType).toBe("complete");
    expect((await handleRpc(req("tools/list"), opts()))?.result?.resultType).toBeUndefined();
  });
  it("answers notifications with nothing and unknown methods with -32601", async () => {
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, opts())).toBeNull();
    expect((await handleRpc(req("nope"), opts()))?.error?.code).toBe(-32601);
  });
});

describe("tools/call", () => {
  it("returns the handler result, and unknown names (incl. prototype keys) as isError", async () => {
    resetLoopBreaker();
    const ok = await handleRpc(req("tools/call", { name: "echo", arguments: { a: 1 } }), opts());
    expect(JSON.parse((ok?.result as any).content[0].text)).toEqual({ a: 1 });
    for (const name of ["constructor", "toString", "missing"]) {
      const r = await handleRpc(req("tools/call", { name }), opts());
      expect((r?.result as any).isError).toBe(true);
    }
  });
  it("blocks writes by default and in dry-run", async () => {
    setGuards({ allowWrite: false, dryRun: false });
    expect(guardMutatingTool(tool("x", true)).blocked).toBe(true);
    setGuards({ allowWrite: true, dryRun: true });
    expect(guardMutatingTool(tool("x", true)).reason).toMatch(/dry-run/);
    setGuards({ allowWrite: true, dryRun: false });
    expect(guardMutatingTool(tool("x", true)).blocked).toBe(false);
    setGuards({ allowWrite: false, dryRun: false });
  });
});

describe("loop breaker (audit #14)", () => {
  it("blocks the 3rd identical call within seconds but not spaced-out polling", () => {
    resetLoopBreaker();
    expect(checkLoopBreaker("poll", {}, 1000)).toBeNull();
    expect(checkLoopBreaker("poll", {}, 1100)).toBeNull();
    expect(checkLoopBreaker("poll", {}, 1200)).toMatch(/LOOP_BREAKER/);
    resetLoopBreaker();
    for (let t = 0; t < 10; t++) expect(checkLoopBreaker("poll", {}, t * 5000)).toBeNull();
  });
});

describe("redaction (audit #10)", () => {
  it("masks secrets in JSON output, bearer tokens and exact env secret values", () => {
    const json = JSON.stringify({ access_token: "abc123xyz", client_secret: "s3cr3t", password: "pw", api_key: "k", n: 1 }, null, 2);
    const out = redactSecrets(json, {});
    for (const leak of ["abc123xyz", "s3cr3t", '"pw"', '"k"']) expect(out).not.toContain(leak);
    expect(out).toContain('"n": 1');
    expect(redactSecrets("Authorization: Bearer abc.def-ghi", {})).not.toContain("abc.def-ghi");
    expect(redactSecrets("echoed SUPERSECRETVALUE here", { REPOMCP_AUTH: "SUPERSECRETVALUE" })).toBe("echoed [REDACTED] here");
    expect(redactSecrets("x-api-key HDRVALUE12345", { REPOMCP_HEADERS: '{"X-Key":"HDRVALUE12345"}' })).not.toContain("HDRVALUE12345");
  });
});

describe("stdio line splitter (audit #15)", () => {
  it("splits lines across chunks and drops an endless line", () => {
    const lines: string[] = [];
    let over = 0;
    const feed = lineSplitter((l) => lines.push(l), () => over++, 10);
    feed('{"a":');
    feed("1}\n\n{}\n");
    expect(lines).toEqual(['{"a":1}', "{}"]);
    feed("x".repeat(11));
    expect(over).toBe(1);
    feed("ok\n");
    expect(lines.at(-1)).toBe("ok");
  });
});
