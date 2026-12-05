import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { discoverBuiltinTools, isSecretFile } from "../src/builtin-tools.js";
import { buildCatalog } from "../src/catalog.js";
import { discoverRepoAdapters } from "../src/adapters/index.js";
import {
  dispatchMcpMessage,
  jsonRpcFrameLog,
  packageVersion,
  resetLoopBreaker,
  setGuards,
} from "../src/bridge.js";
import { parseToolsMode } from "../src/cli.js";

let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "builtin-"));
  outside = mkdtempSync(join(tmpdir(), "outside-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "node_modules/dep"), { recursive: true });
  writeFileSync(join(root, "src/a.ts"), "export function alpha() {}\nconst needle = 1;\nconst NEEDLE2 = 2;\n");
  writeFileSync(join(root, "node_modules/dep/index.js"), "needle");
  writeFileSync(join(root, ".env"), "TOKEN=needle-secret");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(outside, "x.txt"), "outside");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "demo", scripts: { hello: "node -e \"console.log('hi-from-script')\"", fail: "node -e \"process.exit(3)\"" } }),
  );
  writeFileSync(join(root, "README.md"), "# Demo\n\n```bash\nnpm run hello\nnode --version\n```\n");
  symlinkSync(outside, join(root, "link"));
  resetLoopBreaker();
  setGuards({ allowWrite: false, dryRun: false });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  setGuards({ allowWrite: false, dryRun: false });
});

const run = async (name: string, args: Record<string, unknown> = {}) => {
  const d = discoverBuiltinTools(root);
  return d.handlers[name](args) as unknown;
};

describe("builtin tools", () => {
  it("declares exactly the documented generic tools with correct mutability", () => {
    const d = discoverBuiltinTools(root);
    const m = Object.fromEntries(d.tools.map((t) => [t.name, t.mutates]));
    expect(m).toEqual({ repo_status: false, list_tree: false, read_file: false, search_code: false, run_script: true });
    for (const t of d.tools) expect(d.handlers[t.name]).toBeTypeOf("function");
  });

  it("repo_status reports languages, package manager and scripts without a git repo", async () => {
    const r = (await run("repo_status")) as any;
    expect(r.git.repository).toBe(false);
    expect(r.languages.TypeScript).toBe(1);
    expect(r.packageManager).toBe("npm");
    expect(r.scripts[0].names).toContain("hello");
  });

  it("repo_status reads git state", async () => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    const r = (await run("repo_status")) as any;
    expect(r.git.repository).toBe(true);
    expect(r.git.branch).toBe("main");
    expect(r.git.changedFiles).toBeGreaterThan(0);
  });

  it("list_tree skips ignored dirs and symlinks, and honours depth", async () => {
    const r = (await run("list_tree", { depth: 1 })) as any;
    expect(r.entries).toContain("src/");
    expect(r.entries).not.toContain("src/a.ts");
    expect(r.entries.some((e: string) => e.startsWith("node_modules"))).toBe(false);
    expect(r.entries).not.toContain("link/");
    const deep = (await run("list_tree", { path: "src" })) as any;
    expect(deep.entries).toEqual(["src/a.ts"]);
  });

  it("list_tree truncates at max_entries", async () => {
    const r = (await run("list_tree", { max_entries: 2 })) as any;
    expect(r.entries.length).toBe(2);
    expect(r.truncated).toBe(true);
  });

  it("read_file returns content, ranges and caps, and refuses secrets/binaries/escapes", async () => {
    const r = (await run("read_file", { path: "src/a.ts" })) as any;
    expect(r.content).toContain("alpha");
    const range = (await run("read_file", { path: "src/a.ts", start_line: 2, end_line: 2 })) as any;
    expect(range.content).toBe("const needle = 1;");
    const capped = (await run("read_file", { path: "src/a.ts", max_bytes: 5 })) as any;
    expect(capped.content.length).toBe(5);
    expect(capped.truncated).toBe(true);
    await expect(run("read_file", { path: ".env" })).rejects.toThrow(/secret/);
    await expect(run("read_file", { path: "bin.dat" })).rejects.toThrow(/Binary/);
    await expect(run("read_file", { path: "../" + outside.split("/").pop() + "/x.txt" })).rejects.toThrow(/escapes/);
    await expect(run("read_file", { path: "link/x.txt" })).rejects.toThrow(/escapes/);
    await expect(run("read_file", { path: "/etc/passwd" })).rejects.toThrow(/escapes/);
    await expect(run("read_file", { path: "nope.ts" })).rejects.toThrow(/not found/);
    await expect(run("read_file", { path: "src" })).rejects.toThrow(/Not a file/);
  });

  it("search_code finds literals case-insensitively, skips node_modules, .env and symlinks", async () => {
    const r = (await run("search_code", { query: "needle" })) as any;
    expect(r.matches.map((m: any) => `${m.file}:${m.line}`)).toEqual(["src/a.ts:2", "src/a.ts:3"]);
    const cs = (await run("search_code", { query: "needle", case_sensitive: true })) as any;
    expect(cs.matches.length).toBe(1);
    const rx = (await run("search_code", { query: "need.e\\d", regex: true })) as any;
    expect(rx.matches.length).toBe(1);
    const lit = (await run("search_code", { query: "need.e", regex: false })) as any;
    expect(lit.matches.length).toBe(0);
    const cap = (await run("search_code", { query: "needle", max_results: 1 })) as any;
    expect(cap.matches.length).toBe(1);
    expect(cap.truncated).toBe(true);
    await expect(run("search_code", { query: "(", regex: true })).rejects.toThrow(/Invalid regex/);
    await expect(run("search_code", {})).rejects.toThrow(/required/);
    await expect(run("search_code", { query: "x", path: "../" })).rejects.toThrow(/escapes/);
  });

  it("run_script only runs scripts that exist, in contained dirs, and reports exit codes", async () => {
    const ok = (await run("run_script", { script: "hello" })) as any;
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain("hi-from-script");
    const bad = (await run("run_script", { script: "fail" })) as any;
    expect(bad.exitCode).not.toBe(0);
    await expect(run("run_script", { script: "rm -rf /" })).rejects.toThrow(/No script/);
    await expect(run("run_script", { script: "hello", cwd: "../" })).rejects.toThrow(/escapes/);
    await expect(run("run_script", {})).rejects.toThrow(/required/);
  });

  it("isSecretFile spots env and key files but allows examples", () => {
    for (const p of [".env", ".env.local", "a/.dev.vars", "k/id_rsa", "x.pem", "config/credentials.json"]) expect(isSecretFile(p), p).toBe(true);
    for (const p of [".env.example", "src/env.ts", "README.md"]) expect(isSecretFile(p), p).toBe(false);
  });
});

describe("catalog and MCP dispatch", () => {
  const frames = () => jsonRpcFrameLog.map((l) => JSON.parse(l));
  const lastFrame = () => frames()[frames().length - 1];
  const send = async (msg: any, cat: ReturnType<typeof buildCatalog>) => {
    const before = jsonRpcFrameLog.length;
    dispatchMcpMessage(msg, { repoRoot: root, tools: cat.all, listedTools: cat.listed, handlers: cat.handlers });
    for (let i = 0; i < 100 && jsonRpcFrameLog.length === before; i++) await new Promise((r) => setTimeout(r, 10));
    return lastFrame();
  };
  const call = (cat: any, name: string, args: any = {}, id = Math.floor(Math.random() * 1e6)) =>
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, cat);
  const text = (f: any) => f.result.content[0].text as string;

  let cat: ReturnType<typeof buildCatalog>;
  beforeEach(async () => {
    const d = await discoverRepoAdapters(root);
    cat = buildCatalog(d, { allowWrite: false });
  });

  it("lists a small curated set that excludes write-gated tools, with meta-tools present", async () => {
    const f = await send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, cat);
    const names = f.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["repo_status", "list_tree", "read_file", "search_code", "search_tools", "describe_tool", "call_tool"]));
    expect(names).not.toContain("run_script");
    expect(names.some((n: string) => n.startsWith("npm_script_"))).toBe(false);
    expect(cat.all.length).toBeGreaterThan(cat.listed.length);
  });

  it("--tools all lists everything", async () => {
    const d = await discoverRepoAdapters(root);
    const all = buildCatalog(d, { mode: "all" });
    expect(all.listed.length).toBe(all.all.length);
    expect(all.listed.map((t) => t.name)).toContain("run_script");
  });

  it("parseToolsMode reads both flag forms", () => {
    expect(parseToolsMode(["--mcp"])).toBe("curated");
    expect(parseToolsMode(["--tools", "all"])).toBe("all");
    expect(parseToolsMode(["--tools=all"])).toBe("all");
    expect(parseToolsMode(["--tools", "weird"])).toBe("curated");
  });

  it("documented tools answer instead of 'no handler'", async () => {
    for (const [name, args] of [["repo_status", {}], ["search_code", { query: "alpha" }], ["list_tree", {}], ["read_file", { path: "README.md" }]] as const) {
      const f = await call(cat, name, args as any);
      expect(f.result.isError, name).toBeUndefined();
      expect(text(f), name).not.toBe("no handler");
    }
  });

  it("run_script is blocked without --allow-write and in --dry-run, and runs with it", async () => {
    let f = await call(cat, "run_script", { script: "hello" });
    expect(f.result.isError).toBe(true);
    expect(text(f)).toMatch(/Read-only mode/);

    const d = await discoverRepoAdapters(root);
    const wcat = buildCatalog(d, { allowWrite: true });
    setGuards({ allowWrite: true, dryRun: true });
    f = await call(wcat, "run_script", { script: "hello" });
    expect(text(f)).toMatch(/dry-run/);

    setGuards({ allowWrite: true, dryRun: false });
    resetLoopBreaker();
    f = await call(wcat, "run_script", { script: "hello" });
    expect(f.result.isError).toBeUndefined();
    expect(text(f)).toContain("hi-from-script");
  });

  it("search_tools finds unlisted tools, describe_tool explains them, call_tool reaches them", async () => {
    const f = await call(cat, "search_tools", { query: "hello" });
    const res = JSON.parse(text(f));
    expect(res.query).toBe("hello");
    const d = JSON.parse(text(await call(cat, "describe_tool", { name: "read_file" })));
    expect(d.class).toBe("navigate");
    expect(d.listed).toBe(true);
    const viaMeta = await call(cat, "call_tool", { name: "search_code", arguments: { query: "alpha" } });
    expect(JSON.parse(text(viaMeta)).matches.length).toBe(1);
    const unlisted = cat.all.find((t) => !cat.listed.includes(t) && !t.mutates)!;
    expect(unlisted).toBeTruthy();
    const f2 = await call(cat, "call_tool", { name: unlisted.name, arguments: {} });
    expect(text(f2)).not.toBe("no handler");
  });

  it("search_tools reports hidden write-gated matches without listing them", async () => {
    const res = JSON.parse(text(await call(cat, "search_tools", { query: "run script" })));
    expect(res.results.map((r: any) => r.name)).not.toContain("run_script");
    expect(res.hiddenRequiresAllowWrite).toBeGreaterThan(0);
  });

  it("call_tool honours --allow-write for exec tools and rejects bad targets", async () => {
    let f = await call(cat, "call_tool", { name: "run_script", arguments: { script: "hello" } });
    expect(f.result.isError).toBe(true);
    expect(text(f)).toMatch(/Read-only mode/);
    f = await call(cat, "call_tool", { name: "nope" });
    expect(text(f)).toMatch(/Unknown tool/);
    f = await call(cat, "call_tool", { name: "call_tool" });
    expect(text(f)).toMatch(/cannot call itself/);
    f = await call(cat, "call_tool", {});
    expect(f.result.isError).toBe(true);
  });

  it("the loop breaker sees through call_tool", async () => {
    const args = { name: "search_code", arguments: { query: "loopme" } };
    await call(cat, "call_tool", args);
    await call(cat, "call_tool", args);
    const f = await call(cat, "call_tool", args);
    expect(text(f)).toMatch(/LOOP_BREAKER/);
    resetLoopBreaker();
    await call(cat, "search_code", { query: "loopme" });
    await call(cat, "call_tool", args);
    const g = await call(cat, "search_code", { query: "loopme" });
    expect(text(g)).toMatch(/LOOP_BREAKER/);
  });

  it("README-derived tools appear in the catalog, exec ones gated", async () => {
    const readme = cat.all.filter((t) => t.name.startsWith("readme_"));
    expect(readme.length).toBeGreaterThan(0);
    const version = readme.find((t) => t.description.includes("`node --version`"))!;
    expect(version.mutates).toBe(false);
  });

  it("repo_status includes tool counts", async () => {
    const r = JSON.parse(text(await call(cat, "repo_status")));
    expect(r.tools.total).toBe(cat.all.length);
    expect(r.tools.listed).toBe(cat.listed.length);
  });
});

describe("handshake version", () => {
  it("reports the package.json version", async () => {
    const pkg = JSON.parse(require("node:fs").readFileSync(join(__dirname, "..", "package.json"), "utf8"));
    expect(packageVersion()).toBe(pkg.version);
    const before = jsonRpcFrameLog.length;
    dispatchMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }, { tools: [], handlers: {} });
    const f = JSON.parse(jsonRpcFrameLog[before]);
    expect(f.result.serverInfo.version).toBe(pkg.version);
    expect(f.result.serverInfo.version).not.toBe("0.1.0");
  });
});
