import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nameFromTarget, planAdd, snippet, writeConfig } from "../src/agent/add.js";
import { parseArgs } from "../src/agent/args.js";
import { classifyError, suggestNames } from "../src/agent/errors.js";
import { signature, summarize } from "../src/agent/format.js";
import { inspectReport } from "../src/agent/run.js";
import { resolveTarget } from "../src/agent/targets.js";
import { detectRepo } from "../src/surface/detect.js";

const tmp = () => mkdtempSync(join(tmpdir(), "journey-"));

describe("args", () => {
  it("separates positionals, value flags and booleans", () => {
    const p = parseArgs(["call", "t", "tool", "{}", "--surface", "cli", "--include=a,b", "--allow-write"]);
    expect(p.positionals).toEqual(["call", "t", "tool", "{}"]);
    expect(p.flags.get("--surface")).toBe("cli");
    expect(p.flags.get("--include")).toBe("a,b");
    expect(p.flags.get("--allow-write")).toBe(true);
  });
});

describe("errors", () => {
  it("suggests close tool names", () => {
    expect(suggestNames("findPets", ["find_pets", "add_pet", "delete_pet"])[0]).toBe("find_pets");
    expect(suggestNames("zzz", ["find_pets"])).toEqual([]);
  });
  it("classifies download and network failures", () => {
    expect(classifyError(new Error("Download failed (404): u"), "o/r").code).toBe("not_found");
    expect(classifyError(new Error("Download failed (403): u")).code).toBe("rate_limited");
    expect(classifyError(new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND x") })).code).toBe("network");
  });
});

describe("format", () => {
  it("summarizes long arrays and strings, reports the cut", () => {
    const r = summarize({ a: Array.from({ length: 30 }, (_, i) => i), s: "x".repeat(1000) });
    expect((r.value as any).a).toHaveLength(9);
    expect(r.cut).toBe(true);
    expect(summarize({ a: [1] }).cut).toBe(false);
  });
  it("marks optional args", () => {
    expect(signature({ name: "t", description: "", inputSchema: { properties: { a: {}, b: {} }, required: ["a"] } })).toBe("t(a, b?)");
  });
});

describe("add", () => {
  it("names servers from targets", () => {
    expect(nameFromTarget("github:Owner/My.Repo")).toBe("my-repo");
    expect(nameFromTarget("https://api.example.com/openapi.json")).toBe("example");
    expect(nameFromTarget("/home/u/fxapy")).toBe("fxapy");
  });
  it("uses env placeholders, never values", () => {
    const plan = planAdd("github:o/r", ["--allow-write"], true);
    expect(snippet("cursor", plan)).toContain("${env:REPOMCP_AUTH}");
    expect(snippet("claude", plan)).toContain("claude mcp add r -- npx -y @kanchingyg/repomcp serve github:o/r --allow-write");
    expect(snippet("codex", plan)).toContain('env_vars = ["REPOMCP_AUTH"]');
  });
  it("merges into an existing .mcp.json and refuses invalid JSON", () => {
    const dir = tmp();
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    writeConfig("claude", dir, planAdd("github:o/r", [], false));
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
    expect(Object.keys(doc.mcpServers)).toEqual(["other", "r"]);
    writeFileSync(join(dir, ".mcp.json"), "{nope");
    expect(() => writeConfig("claude", dir, planAdd("github:o/r", [], false))).toThrow(/not valid JSON/);
    expect(() => writeConfig("codex", dir, planAdd("github:o/r", [], false))).toThrow();
  });
});

describe("targets and report", () => {
  it("flags empty repos and rejects HTML specs", async () => {
    const dir = tmp();
    expect((await resolveTarget(dir)).empty).toBe(true);
    writeFileSync(join(dir, "doc.json"), "<!DOCTYPE html><html>");
    await expect(resolveTarget(dir, { spec: "doc.json" })).rejects.toThrow(/HTML/);
    await expect(resolveTarget(dir, { path: "../" })).rejects.toThrow(/inside the repo/);
    await expect(resolveTarget(join(dir, "missing"))).rejects.toThrow(/No such path/);
  });
  it("serves a single spec file chosen with --spec in a monorepo, and reports not-fit repos", async () => {
    const dir = tmp();
    const spec = (title: string, path: string) => JSON.stringify({ openapi: "3.0.0", info: { title, version: "1" }, servers: [{ url: "https://x.test" }], paths: { [path]: { get: { operationId: "op" + title, responses: { 200: { description: "ok" } } } } } });
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "a", "openapi.json"), spec("A", "/a"));
    writeFileSync(join(dir, "b", "openapi.json"), spec("B", "/b"));
    const t = await resolveTarget(dir, { spec: "b/openapi.json" });
    const v = await detectRepo(t.root, {});
    expect(v.primary?.label).toContain("B");
    const whole = await resolveTarget(dir);
    const report = inspectReport(whole, await detectRepo(whole.root, {}), {});
    expect(report.specFiles).toHaveLength(2);
    // Two equal specs side by side: nothing is served until one is chosen, and the answer names the flags.
    expect(report).toMatchObject({ fit: "ambiguous", servable: false, exit: 2 });
    expect((report.choose as { flags: string }[]).map((c) => c.flags).sort()).toEqual(["--spec a/openapi.json", "--spec b/openapi.json"]);

    const empty = await resolveTarget(tmp());
    const r2 = inspectReport(empty, await detectRepo(empty.root, {}), {});
    expect(r2).toMatchObject({ servable: false, exit: 2 });
    expect((r2.whatWouldFit as string[]).length).toBeGreaterThan(0);
  });
});

describe("serve", () => {
  it("prepares a transport-free toolset with instructions that name hidden write tools", async () => {
    const dir = tmp();
    const op = (id: string, m: string) => ({ [m]: { operationId: id, responses: { 200: { description: "ok" } } } });
    writeFileSync(join(dir, "openapi.json"), JSON.stringify({ openapi: "3.0.0", info: { title: "Pets", version: "1" }, servers: [{ url: "https://x.test" }], paths: { "/p": { ...op("list", "get"), ...op("add", "post") } } }));
    const { prepare } = await import("../src/surface/serve.js");
    const { toolset, instructions } = await prepare(dir, {});
    expect(toolset?.all.map((t) => t.name)).toEqual(["list"]);
    expect(instructions).toContain("1 state-changing tools are hidden");
    expect(instructions).toContain("Pets");
  });
});
