import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";


import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { assertSafeTarListing, fetchChecked, isPrivateOrReservedIp, readCompleteMarker } from "../src/adapters/remote-target.js";
import { declaresMcp, mcpSurface } from "../src/surface/mcp.js";
import { readmeBrief } from "../src/surface/serve.js";

const tmp = () => mkdtempSync(join(tmpdir(), "repomcp-h-"));

describe("remote fetch hardening", () => {
  it("blocks the ranges the old check let through", () => {
    for (const a of ["0.0.0.0", "100.64.0.1", "::", "::ffff:127.0.0.1", "fe80::1", "169.254.169.254"]) expect(isPrivateOrReservedIp(a), a).toBe(true);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
  });
  it("rechecks every redirect hop", async () => {
    const fake = (async (u: string) => (u.includes("example.com") ? new Response(null, { status: 302, headers: { location: "https://169.254.169.254/x" } }) : new Response("ok"))) as unknown as typeof fetch;
    await expect(fetchChecked("https://example.com/a", {}, fake)).rejects.toThrow(/SSRF|disallowed/);
  });
  it("rejects tar links and traversal", () => {
    expect(() => assertSafeTarListing("lrwxrwxrwx 0/0 0 2020-01-01 00:00 a/b -> /etc/passwd\n")).toThrow(/link/);
    expect(() => assertSafeTarListing("-rw-r--r-- 0/0 5 2020-01-01 00:00 ../evil\n")).toThrow(/path/);
    expect(() => assertSafeTarListing("-rw-r--r-- 0/0 5 2020-01-01 00:00 a/ok.txt\n")).not.toThrow();
  });
  it("expires a cached copy after a day", () => {
    const d = tmp();
    const m = join(d, ".repomcp-complete");
    writeFileSync(m, "ok");
    expect(readCompleteMarker(d)).toBe(true);
    const old = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(m, old, old);
    expect(readCompleteMarker(d)).toBe(false);
  });
});

describe("native MCP surface", () => {
  it("detects a declared server and serves its tools through the binary", async () => {
    const d = tmp();
    writeFileSync(join(d, "server.json"), "{}");
    expect(declaresMcp(d, "x")).toBe("flag");
    const bin = join(d, "fake-mcp");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
let b="";process.stdin.on("data",c=>{b+=c;let i;while((i=b.indexOf("\\n"))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id===undefined)continue;
const r=m.method==="tools/list"?{tools:[{name:"ping",description:"Ping",inputSchema:{type:"object",properties:{}},annotations:{readOnlyHint:true}},{name:"wipe",description:"Wipe",inputSchema:{type:"object",properties:{}}}]}:m.method==="tools/call"?{content:[{type:"text",text:"pong "+process.argv.slice(2).join(" ")}]}:{};
console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:r}))}});`,
      { mode: 0o755 },
    );
    const s = await mcpSurface(bin, "fake", "package.json", { allowWrite: false });
    expect(s?.tools.map((t) => [t.name, t.mutates])).toEqual([["ping", false], ["wipe", true]]);
    expect(await s!.handlers.ping({})).toBe("pong --mcp");
  });
  it("ignores a repo that does not declare one", () => {
    expect(declaresMcp(tmp(), "x")).toBeUndefined();
  });
});

describe("README brief", () => {
  it("carries the purpose and env var names, skipping badges and headings", () => {
    const d = tmp();
    writeFileSync(join(d, "README.md"), "# t\n\n[![ci](a)](b)\n\nScans an AWS account for hidden costs and prints a report.\n\nSet AWS_PROFILE and CF_API_TOKEN.\n");
    const b = readmeBrief(d);
    expect(b).toContain("Scans an AWS account");
    expect(b).toContain("AWS_PROFILE");
  });
});
