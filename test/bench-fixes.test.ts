import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHelpText, singleCommandSafety } from "../src/adapters/cli-crawler.js";
import { consoleScripts, findDeclaredClis, goBinName } from "../src/surface/cli.js";
import { declaresMcp } from "../src/surface/mcp.js";
import { findSpecFiles, loadSpecs, openApiSurface, READ_VERB } from "../src/surface/openapi.js";
import { scanSource } from "../src/surface/route-scan.js";
import { buildToolset, estTokens, parseBudget, replyCharsFor, terseTool } from "../src/surface/serve.js";
import type { RepomcpTool } from "../src/types.js";
import type { Surface } from "../src/surface/types.js";

const tmp = () => mkdtempSync(join(tmpdir(), "repomcp-fix-"));

describe("spec discovery", () => {
    it("finds a spec whose openapi key comes last (sorted keys) and skips a yaml twin of a json", () => {
        const d = tmp();
        const pad = "x".repeat(6000);
        writeFileSync(join(d, "spec3.json"), JSON.stringify({ components: { pad }, paths: { "/a": { get: { operationId: "a", responses: {} } } }, openapi: "3.0.0" }, null, 1).replace(/\n/g, "\n"));
        writeFileSync(join(d, "spec3.yaml"), "openapi: 3.0.0\npaths:\n  /b:\n    get:\n      operationId: b\n");
        expect(findSpecFiles(d).some((f) => f.endsWith("spec3.json"))).toBe(true);
        const specs = loadSpecs(d);
        expect(specs).toHaveLength(1);
        expect(specs[0].operations[0].path).toBe("/a");
    });
    it("serves RPC-style POST reads without --allow-write and keeps other POSTs as writes", () => {
        const ops = ["/items/get", "/items/remove", "/a/create", "/b/create", "/c/create", "/d/list"].map((path) => ({ tool: path.replace(/\W/g, "_"), method: "post", path, summary: path, params: [], needsAuth: false, tags: [] }));
        const s = openApiSurface({ file: "x", servers: ["http://x.test"], schemes: [], operations: ops as never }, "/");
        const mut = Object.fromEntries(s.tools.map((t) => [t.description.match(/\/\S+/)?.[0].replace(/[,)]/, ""), t.mutates]));
        expect(mut["/items/get"]).toBe(false);
        expect(mut["/d/list"]).toBe(false);
        expect(mut["/items/remove"]).toBe(true);
        expect(READ_VERB.test("create")).toBe(false);
    });
});

describe("declared CLIs", () => {
    it("reads console_scripts from setup.cfg and setup.py, one name per target", () => {
        expect(consoleScripts("[options.entry_points]\nconsole_scripts =\n    http = httpie.__main__:main\n    https = httpie.__main__:main\n    httpie = httpie.manager:main\n\n[options.extras_require]\ndev = x\n", true)).toEqual(["http", "httpie"]);
        expect(consoleScripts(`setup(entry_points={"console_scripts": ["pre-commit = pre_commit.main:main", "other=a.b:c"]})`, false)).toEqual(["pre-commit", "other"]);
    });
    it("declares a setup.cfg bin and skips fuzz and test packages", () => {
        const d = tmp();
        writeFileSync(join(d, "setup.cfg"), "[options.entry_points]\nconsole_scripts =\n    tool = tool.main:run\n");
        mkdirSync(join(d, "fuzz"));
        writeFileSync(join(d, "fuzz", "Cargo.toml"), '[package]\nname = "fuzz"\n');
        expect(findDeclaredClis(d).map((c) => c.bin)).toEqual(["tool"]);
    });
    it("reads a Cargo bin name even when authors holds brackets, and serves one CLI per repo", () => {
        const d = tmp();
        writeFileSync(join(d, "Cargo.toml"), '[package]\nname = "hf"\nauthors = ["A <a@b.c>"]\nversion = "1"\n\n[dependencies]\nx = "1"\n');
        mkdirSync(join(d, "src"));
        writeFileSync(join(d, "src", "main.rs"), "fn main() {}");
        expect(findDeclaredClis(d).map((c) => c.bin)).toEqual(["hf"]);
    });
    it("names a Go binary without the major-version suffix and ignores gin web servers", () => {
        expect(goBinName("github.com/mikefarah/yq/v4")).toBe("yq");
        expect(goBinName("github.com/FiloSottile/age")).toBe("age");
        const d = tmp();
        writeFileSync(join(d, "go.mod"), "module example.com/web\n");
        writeFileSync(join(d, "main.go"), 'package main\nimport "github.com/gin-gonic/gin"\nfunc main() { gin.Default() }\n');
        expect(findDeclaredClis(d)).toEqual([]);
    });
});

describe("own MCP server detection", () => {
    it("starts an SDK-based server on stdio and a README --mcp one with the flag", () => {
        const a = tmp();
        writeFileSync(join(a, "pyproject.toml"), '[project]\ndependencies = [\n    "mcp>=2.3,<3",\n]\n');
        expect(declaresMcp(a, "x")).toBe("stdio");
        const b = tmp();
        writeFileSync(join(b, "README.md"), "run `tool --mcp` to serve\n");
        expect(declaresMcp(b, "tool")).toBe("flag");
        const c = tmp();
        writeFileSync(join(c, "package.json"), '{"dependencies":{"left-pad":"1"}}');
        expect(declaresMcp(c, "x")).toBeUndefined();
    });
});

describe("single-command CLIs", () => {
    it("serves a check/dry-run flag as the forced read-only mode and a search tool without its exec flags", () => {
        const black = singleCommandSafety(parseHelpText("Usage: black [OPTIONS] SRC\n\nOptions:\n  --check   Do not write\n  -l, --line-length INT  Width\n"), "The uncompromising code formatter");
        expect(black?.force).toEqual({ check: true });
        expect(black?.flags.map((f) => f.name)).toEqual(["line_length"]);
        const fd = singleCommandSafety(parseHelpText("Usage: fd [OPTIONS] [pattern]\n\nOptions:\n  -x, --exec CMD  run a command\n  -H, --hidden  Search hidden\n"), "A program to find entries in your filesystem");
        expect(fd?.flags.map((f) => f.name)).toEqual(["hidden"]);
        expect(singleCommandSafety(parseHelpText("Usage: http-server [path]\n\nOptions:\n  -p, --port N  Port\n"), "A simple http server")).toBeUndefined();
    });
    it("reads argparse subcommands from the braces line", () => {
        const p = parseHelpText("usage: pc [-h]\n                  {run,install} ...\n\npositional arguments:\n  {run,install}\n    run   Run hooks.\n");
        expect(p.subcommands).toEqual(["run", "install"]);
    });
});

describe("routes", () => {
    it("scans gin and chi routes", () => {
        const src = 'import "github.com/gin-gonic/gin"\nr.GET("/tags", h)\nv1.POST("/users/:id", h)\nr.Get("/ping", h)';
        expect(scanSource(src).map((r) => `${r.method} ${r.path}`)).toEqual(["GET /tags", "POST /users/{id}", "GET /ping"]);
    });
});

describe("context budget", () => {
    const mk = (n: number): Surface => {
        const tools: RepomcpTool[] = Array.from({ length: n }, (_, i) => ({
            name: `get_item_${i}`,
            description: `Fetch item number ${i} from the store with every detail you could want (GET /items/${i}, needs auth)`,
            inputSchema: { type: "object", properties: { id: { type: "string", description: "x".repeat(200) }, verbose: { type: "boolean", description: "y".repeat(200) } }, required: ["id"] },
            mutates: false,
            annotations: { readOnlyHint: true },
        }));
        return { kind: "openapi", source: "s", label: "Demo", confidence: "high", executable: true, tools, handlers: Object.fromEntries(tools.map((t) => [t.name, async () => "ok"])), notes: [] };
    };
    const cost = (ts: ReturnType<typeof buildToolset>) => estTokens(JSON.stringify(ts.listed) + (ts.instructions ?? ""));
    it("changes nothing without a budget", () => {
        const ts = buildToolset(mk(10), {});
        expect(ts.tier).toBe("full");
        expect(ts.listed).toHaveLength(10);
    });
    it("picks the richest tier that fits and keeps every tool callable", () => {
        const surface = mk(50);
        const full = buildToolset(surface, { budget: 100_000 });
        expect(full.tier).toBe("full");
        const terse = buildToolset(surface, { budget: 6000 });
        expect(terse.tier).toBe("terse");
        expect(cost(terse)).toBeLessThanOrEqual(6000);
        const top = buildToolset(surface, { budget: 2000 });
        expect(top.tier).toBe("top");
        expect(top.listed.length).toBeLessThan(53);
        expect(cost(top)).toBeLessThanOrEqual(2000);
        const meta = buildToolset(surface, { budget: 300 });
        expect(meta.tier).toBe("meta");
        expect(meta.listed.map((t) => t.name)).toEqual(["search_tools", "describe_tool", "call_tool"]);
        expect(meta.all.length).toBe(53);
        expect(meta.instructions).toMatch(/no tools are listed/);
        expect(Object.keys(meta.handlers)).toContain("get_item_7");
    });
    it("terse tools drop property prose but keep types, enums and required", () => {
        const t = terseTool({ name: "a", description: "d".repeat(200), inputSchema: { type: "object", properties: { s: { type: "string", enum: ["x", "y"], description: "long" } }, required: ["s"] } });
        expect(t.description.length).toBeLessThanOrEqual(90);
        expect(t.inputSchema).toEqual({ type: "object", properties: { s: { type: "string", enum: ["x", "y"] } }, required: ["s"] });
    });
    it("validates the budget and scales the reply cap", () => {
        expect(parseBudget(undefined)).toBeUndefined();
        expect(parseBudget("8000")).toBe(8000);
        expect(() => parseBudget("12")).toThrow(/500/);
        expect(replyCharsFor(8000)).toBe(16000);
        expect(replyCharsFor(undefined)).toBe(60000);
        expect(replyCharsFor(100000)).toBe(60000);
    });
});
