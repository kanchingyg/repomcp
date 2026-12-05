import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HARNESSES, planAdd, planRemote, snippet, writeConfig, type Harness } from "../src/agent/add.js";

const stdio = planAdd("github:acme/api", ["--allow-write"], true);
const remote = planRemote("https://repomcp.example.com/mcp", "api");
// claude/gemini/qwen print CLI commands first, so read their file form through --write.
const json = (h: Harness, p = stdio) => {
  const text = snippet(h, p);
  if (text.startsWith("{") || text.startsWith("//")) return JSON.parse(text.replace(/^\/\/.*\n/, ""));
  const d = mkdtempSync(join(tmpdir(), "repomcp-add-"));
  return JSON.parse(readFileSync(writeConfig(h, d, p), "utf8"));
};

describe("stdio entries", () => {
  it("claude CLI and codex env_vars (an allowlist of variable names to forward)", () => {
    expect(snippet("claude", stdio)).toContain("claude mcp add api -- npx -y @kanchingyg/repomcp serve github:acme/api --allow-write");
    expect(snippet("codex", stdio)).toContain('env_vars = ["REPOMCP_AUTH"]');
    expect(snippet("codex", stdio)).toContain("[mcp_servers.api]");
  });
  it("per-client container keys and env syntax", () => {
    expect(json("cursor").mcpServers.api).toEqual({ command: "npx", args: stdio.args, env: { REPOMCP_AUTH: "${env:REPOMCP_AUTH}" } });
    expect(json("vscode").servers.api.type).toBe("stdio");
    expect(json("claude").mcpServers.api.env.REPOMCP_AUTH).toBe("${REPOMCP_AUTH}");
    expect(json("roo").mcpServers.api.command).toBe("npx");
    expect(json("cline").mcpServers.api.env.REPOMCP_AUTH).toBe("<REPOMCP_AUTH>");
    expect(json("zed").context_servers.api.command).toBe("npx");
    expect(json("windsurf").mcpServers.api.env.REPOMCP_AUTH).toBe("${env:REPOMCP_AUTH}");
    expect(json("gemini").mcpServers.api.env.REPOMCP_AUTH).toBe("$REPOMCP_AUTH");
    expect(json("kilocode").mcp.api).toEqual({ type: "local", command: ["npx", ...stdio.args], environment: { REPOMCP_AUTH: "{env:REPOMCP_AUTH}" } });
    expect(json("opencode").mcp.servers.api.type).toBe("local");
  });
  it("dsh YAML entry", () => {
    const y = snippet("dsh", stdio);
    expect(y).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(y).toContain("transport: stdio");
    expect(y).toContain("REPOMCP_AUTH: !!js process.env.REPOMCP_AUTH");
  });
});

describe("remote (--url) entries", () => {
  it("send the bearer token by reference, never inline", () => {
    expect(snippet("claude", remote)).toBe('claude mcp add --transport http api https://repomcp.example.com/mcp --header "Authorization: Bearer $REPOMCP_TOKEN"');
    expect(json("claude", remote).mcpServers.api).toEqual({ type: "http", url: "https://repomcp.example.com/mcp", headers: { Authorization: "Bearer ${REPOMCP_TOKEN}" } });
    expect(json("cursor", remote).mcpServers.api.headers.Authorization).toBe("Bearer ${env:REPOMCP_TOKEN}");
    expect(json("vscode", remote).servers.api).toMatchObject({ type: "http", url: remote.url });
    expect(json("cline", remote).mcpServers.api.type).toBe("streamableHttp");
    expect(json("roo", remote).mcpServers.api.type).toBe("streamable-http");
    expect(json("gemini", remote).mcpServers.api.httpUrl).toBe(remote.url);
    expect(json("qwen", remote).mcpServers.api.httpUrl).toBe(remote.url);
    expect(json("windsurf", remote).mcpServers.api.serverUrl).toBe(remote.url);
    expect(json("zed", remote).context_servers.api.url).toBe(remote.url);
    expect(json("opencode", remote).mcp.servers.api).toMatchObject({ type: "remote", url: remote.url, oauth: false });
    expect(json("kilocode", remote).mcp.api.headers.Authorization).toBe("Bearer {env:REPOMCP_TOKEN}");
    expect(snippet("codex", remote)).toContain('bearer_token_env_var = "REPOMCP_TOKEN"');
    expect(snippet("gemini", remote)).toContain('gemini mcp add --transport http api https://repomcp.example.com/mcp -H "Authorization: Bearer $REPOMCP_TOKEN"');
    expect(snippet("dsh", remote)).toContain("transport: streamable-http");
  });
  it("loopback urls get no auth header unless forced; bad urls are refused", () => {
    expect(planRemote("http://localhost:8787/mcp", "x").token).toBe(false);
    expect(json("claude", planRemote("http://127.0.0.1:8787/mcp", "x")).mcpServers.x.headers).toBeUndefined();
    expect(planRemote("http://localhost:8787/mcp", "x", true).token).toBe(true);
    expect(() => planRemote("not a url", "x")).toThrow(/--url/);
  });
  it("every harness produces something", () => {
    for (const h of HARNESSES) expect(snippet(h, remote).length, h).toBeGreaterThan(10);
  });
});

describe("--write", () => {
  it("merges into project files, keeping other servers and settings", () => {
    const d = mkdtempSync(join(tmpdir(), "repomcp-add-"));
    writeConfig("claude", d, stdio);
    writeConfig("claude", d, { ...stdio, name: "second" });
    const doc = JSON.parse(readFileSync(join(d, ".mcp.json"), "utf8"));
    expect(Object.keys(doc.mcpServers)).toEqual(["api", "second"]);
    writeConfig("opencode", d, remote);
    expect(JSON.parse(readFileSync(join(d, "opencode.json"), "utf8")).mcp.servers.api.url).toBe(remote.url);
    expect(writeConfig("roo", d, stdio)).toBe(join(d, ".roo", "mcp.json"));
    expect(writeConfig("gemini", d, stdio)).toBe(join(d, ".gemini", "settings.json"));
    expect(() => writeConfig("zed", d, stdio)).toThrow(/copy the printed snippet/);
    expect(() => writeConfig("codex", d, stdio)).toThrow(/copy the printed snippet/);
  });
});
