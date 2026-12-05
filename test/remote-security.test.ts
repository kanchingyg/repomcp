import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setGuards } from "../src/bridge.js";
import { runAgentCommand } from "../src/agent/run.js";
import { prepare } from "../src/surface/serve.js";

let server: Server;
let port = 0;
const hits: { method?: string; url?: string; key?: string }[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, key: String(req.headers["x-api-key"] ?? "") });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ access_token: "leakyvalue123", echoed: process.env.REPOMCP_AUTH }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
afterAll(() => server.close());

function specDir(servers: string): string {
  const d = mkdtempSync(join(tmpdir(), "repomcp-sec-"));
  writeFileSync(
    join(d, "openapi.json"),
    JSON.stringify({
      openapi: "3.0.0",
      info: { title: "t", version: "1" },
      servers: [{ url: servers }],
      components: { securitySchemes: { k: { type: "apiKey", in: "header", name: "X-Api-Key" } } },
      security: [{ k: [] }],
      paths: {
        "/meta": { get: { operationId: "meta", responses: { 200: { description: "ok" } } } },
        "/items/{id}": { delete: { operationId: "del", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      },
    }),
  );
  return d;
}

describe("served API calls (audit #1, #2)", () => {
  it("refuse a spec-declared loopback server and never send the credential", async () => {
    process.env.REPOMCP_AUTH = "SUPERSECRET1";
    hits.length = 0;
    const { toolset } = await prepare(specDir(`http://127.0.0.1:${port}`), {});
    await expect(toolset!.handlers.meta({})).rejects.toThrow(/private or metadata/);
    expect(hits).toHaveLength(0);
    delete process.env.REPOMCP_AUTH;
  });
  it("with --base-url (operator named it) calls go through, credential included, and output is redacted by the bridge", async () => {
    process.env.REPOMCP_AUTH = "SUPERSECRET1";
    hits.length = 0;
    const { toolset } = await prepare(specDir("https://api.example.invalid"), { baseUrl: `http://127.0.0.1:${port}` });
    await toolset!.handlers.meta({});
    expect(hits[0].key).toBe("SUPERSECRET1");
    delete process.env.REPOMCP_AUTH;
  });
  it("send no credential to a public spec-declared host and tell the agent why", async () => {
    process.env.REPOMCP_AUTH = "SUPERSECRET1";
    const { instructions } = await prepare(specDir("https://api.example.invalid"), {});
    expect(instructions).toMatch(/Credentials are not sent/);
    delete process.env.REPOMCP_AUTH;
  });
});

describe("call --dry-run (audit #7) and redaction (audit #10)", () => {
  async function run(argv: string[]): Promise<string> {
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((c: string) => (out.push(String(c)), true)) as never);
    try {
      await runAgentCommand(argv);
    } finally {
      spy.mockRestore();
      setGuards({ allowWrite: false, dryRun: false });
    }
    return out.join("");
  }
  it("does not execute a mutating tool", async () => {
    hits.length = 0;
    const out = await run(["call", specDir("https://api.example.invalid"), "del", '{"id":"7"}', "--base-url", `http://127.0.0.1:${port}`, "--allow-write", "--dry-run"]);
    expect(out).toMatch(/dry-run/);
    expect(hits).toHaveLength(0);
  });
  it("redacts JSON secrets and the environment's own secret in call output", async () => {
    process.env.REPOMCP_AUTH = "ENVSECRET-9999";
    const out = await run(["call", specDir("https://api.example.invalid"), "meta", "{}", "--base-url", `http://127.0.0.1:${port}`, "--raw"]);
    delete process.env.REPOMCP_AUTH;
    expect(out).not.toContain("leakyvalue123");
    expect(out).not.toContain("ENVSECRET-9999");
    expect(out).toContain("[REDACTED]");
  });
});
