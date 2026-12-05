import { describe, expect, it } from "vitest";
import { createGuard, isPrivateAddress } from "../src/guard.js";
import { buildRequest, type OpenApiOperation } from "../src/surface/openapi.js";

type Call = { url: string; headers: Record<string, string>; method: string };
const fake = (script: (url: string, n: number) => Response) => {
  const calls: Call[] = [];
  const f = (async (u: string | URL, init?: RequestInit) => {
    calls.push({ url: String(u), headers: Object.fromEntries(new Headers(init?.headers)), method: init?.method ?? "GET" });
    return script(String(u), calls.length);
  }) as typeof fetch;
  return { f, calls };
};
const ok = () => new Response("{}", { status: 200 });
const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });
const env = { REPOMCP_AUTH: "TOPSECRET123", REPOMCP_HEADERS: '{"X-Key":"HDRSECRET99"}' };
const creds = { "x-api-key": "TOPSECRET123", authorization: "Bearer TOPSECRET123", "X-Key": "HDRSECRET99", accept: "application/json" };

describe("private address ranges (audit #1)", () => {
  it("flags metadata, loopback, link-local, RFC1918, CGNAT, 0.0.0.0, ULA, mapped v4", () => {
    for (const a of ["169.254.169.254", "127.0.0.1", "::1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "fc00::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1", "localhost", "[::1]"]) expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111"]) expect(isPrivateAddress(a), a).toBe(false);
  });
  it("blocks a spec whose servers point at the metadata service or localhost, but allows an operator-named local base", async () => {
    const { f, calls } = fake(ok);
    const g = createGuard({ fetchImpl: f, env });
    g.pin("http://169.254.169.254", false);
    await expect(g.fetch("http://169.254.169.254/latest/meta-data/iam/")).rejects.toThrow(/private or metadata/);
    g.pin("http://127.0.0.1:3000", false);
    await expect(g.fetch("http://127.0.0.1:3000/x")).rejects.toThrow(/private or metadata/);
    expect(calls).toHaveLength(0);
    g.pin("http://127.0.0.1:3000", true);
    await g.fetch("http://127.0.0.1:3000/x");
    expect(calls).toHaveLength(1);
  });
  it("blocks a redirect from a public API to a private address", async () => {
    const { f } = fake((u) => (u.includes("93.184.216.34") ? redirect("http://169.254.169.254/latest/meta-data/") : ok()));
    const g = createGuard({ fetchImpl: f, env });
    g.pin("http://93.184.216.34", true);
    await expect(g.fetch("http://93.184.216.34/x")).rejects.toThrow(/private or metadata/);
  });
  it("allows private targets with allowPrivate", async () => {
    const { f, calls } = fake(ok);
    const g = createGuard({ fetchImpl: f, env, allowPrivate: true });
    g.pin("http://169.254.169.254", false);
    await g.fetch("http://169.254.169.254/x");
    expect(calls).toHaveLength(1);
  });
});

describe("credentials only go to a trusted pinned origin (audit #2)", () => {
  it("strips REPOMCP_AUTH and REPOMCP_HEADERS values when the base came from the spec", async () => {
    const { f, calls } = fake(ok);
    const g = createGuard({ fetchImpl: f, env });
    g.pin("https://93.184.216.34", false);
    await g.fetch("https://93.184.216.34/x?key=TOPSECRET123&q=1", { headers: creds });
    expect(calls[0].headers).toEqual({ accept: "application/json" });
    expect(calls[0].url).toBe("https://93.184.216.34/x?q=1");
  });
  it("keeps them for a trusted base", async () => {
    const { f, calls } = fake(ok);
    const g = createGuard({ fetchImpl: f, env });
    g.pin("https://93.184.216.34", true);
    await g.fetch("https://93.184.216.34/x", { headers: creds });
    expect(calls[0].headers["x-api-key"]).toBe("TOPSECRET123");
  });
  it("drops credentials (including custom headers) on a cross-origin redirect and still follows it", async () => {
    const { f, calls } = fake((u) => (u.startsWith("https://93.184.216.34") ? redirect("https://8.8.8.8/landing") : ok()));
    const g = createGuard({ fetchImpl: f, env });
    g.pin("https://93.184.216.34", true);
    await g.fetch("https://93.184.216.34/x", { headers: creds });
    expect(calls[0].headers["x-api-key"]).toBe("TOPSECRET123");
    expect(calls[1].url).toBe("https://8.8.8.8/landing");
    expect(calls[1].headers).toEqual({ accept: "application/json" });
  });
  it("refuses cross-origin 307 of a POST and https to http downgrades", async () => {
    const a = fake(() => redirect("https://8.8.8.8/p", 307));
    const g = createGuard({ fetchImpl: a.f, env });
    g.pin("https://93.184.216.34", true);
    await expect(g.fetch("https://93.184.216.34/x", { method: "POST", body: "{}" })).rejects.toThrow(/cross-origin 307/);
    const b = fake(() => redirect("http://93.184.216.34/x"));
    const g2 = createGuard({ fetchImpl: b.f, env });
    g2.pin("https://93.184.216.34", true);
    await expect(g2.fetch("https://93.184.216.34/x")).rejects.toThrow(/https to http/);
  });
});

describe("a spec path can not change the host (audit #3)", () => {
  const op = (path: string, params: OpenApiOperation["params"] = []): OpenApiOperation => ({ tool: "t", method: "get", path, summary: "", params, needsAuth: false, tags: [] } as OpenApiOperation);
  it("rejects paths that turn the base into userinfo or a longer host", async () => {
    const { f, calls } = fake(ok);
    const g = createGuard({ fetchImpl: f, env });
    g.pin("https://93.184.216.34", true);
    for (const path of ["@8.8.8.8/y", ".evil.test/x"]) {
      const req = buildRequest(op(path), {}, "https://93.184.216.34");
      await expect(g.fetch(req.url, req.init)).rejects.toThrow(/outside the API base|blocked/);
    }
    expect(calls).toHaveLength(0);
  });
  it("rejects '..' path arguments, and stays under the base path", async () => {
    expect(() => buildRequest(op("/u/{id}", [{ name: "id", in: "path", required: true }] as any), { id: ".." }, "https://x.test/api")).toThrow(/\.\./);
    const { f } = fake(ok);
    const g = createGuard({ fetchImpl: f, env });
    g.pin("https://93.184.216.34/api", true);
    await expect(g.fetch("https://93.184.216.34/api/../admin")).rejects.toThrow(/base path/);
  });
});

describe("response cap", () => {
  it("truncates an endless body", async () => {
    const big = () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1_000_000)) }), { status: 200 });
    const g = createGuard({ fetchImpl: fake(big).f, env });
    g.pin("https://93.184.216.34", true);
    const res = await g.fetch("https://93.184.216.34/x");
    expect((await res.arrayBuffer()).byteLength).toBe(5_000_000);
  });
});
