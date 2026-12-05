import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHelpText, singleCommandSafety, suggestsMutating } from "../src/adapters/cli-crawler.js";
import { findDeclaredClis, nativeBins } from "../src/surface/cli.js";
import { parseSpecText } from "../src/surface/openapi.js";
import { cacheGet } from "../src/cache.js";

const tmp = () => mkdtempSync(join(tmpdir(), "repomcp-r3-"));
const cacheDir = tmp();
process.env.REPOMCP_CACHE_DIR = cacheDir;
afterAll(() => delete process.env.REPOMCP_CACHE_DIR);

describe("native (C/C++) CLIs", () => {
  it("reads bin_PROGRAMS, installed CMake executables and installed meson executables", () => {
    expect(nativeBins("/x/Makefile.am", "noinst_PROGRAMS = t\nbin_PROGRAMS = jq \\\n  jqx$(EXEEXT)\nlib_LTLIBRARIES = libjq.la\n")).toEqual(["jq", "jqx"]);
    const cmake = "project(tool)\nadd_executable(tool main.c)\nadd_executable(tool_test t.c)\nadd_executable(${PROJECT_NAME}-x y.c)\ninstall(TARGETS tool tool_lib RUNTIME DESTINATION bin)\n";
    expect(nativeBins("/x/CMakeLists.txt", cmake)).toEqual(["tool"]);
    expect(nativeBins("/x/meson.build", "executable('foo', 'a.c', install: true)\nexecutable('bar', 'b.c')\n")).toEqual(["foo"]);
  });
  it("declares an autotools program with a build hint, driven from the configure.ac directory", () => {
    const d = tmp();
    writeFileSync(join(d, "configure.ac"), "AC_INIT([jq],[1])\n");
    writeFileSync(join(d, "Makefile.am"), "bin_PROGRAMS = zzprog\n");
    const [c] = findDeclaredClis(d);
    expect(c).toMatchObject({ bin: "zzprog", ecosystem: "c", dir: d });
    expect(c.hint).toMatch(/configure/);
    expect(c.prepare?.some((s) => s[0] === "make")).toBe(true);
  });
  it("ignores a library whose CMake only builds examples", () => {
    const d = tmp();
    writeFileSync(join(d, "CMakeLists.txt"), "add_library(z z.c)\nadd_executable(example e.c)\ninstall(TARGETS z)\n");
    expect(findDeclaredClis(d)).toEqual([]);
  });
});

describe("read-only exposure", () => {
  it("treats completion scripts, evaluators and validators as read-only, and keeps check-out and find-and-replace as writes", () => {
    expect(suggestsMutating(["completion", "bash"])).toBe(false);
    expect(suggestsMutating(["eval-all"])).toBe(false);
    expect(suggestsMutating(["validate-config"])).toBe(false);
    expect(suggestsMutating(["check-out"])).toBe(true);
    expect(suggestsMutating(["find-and-replace"])).toBe(true);
    expect(suggestsMutating(["run"])).toBe(true);
  });
  it("accepts an --offline flag only when its own help says it only prints", () => {
    const http = parseHelpText("usage:\n    http [METHOD] URL\n\nOptions:\n  --offline\n      Build the request and print it but don't actually send it.\n  --download\n      Save the body to a file.\n");
    const safe = singleCommandSafety(http, "HTTP client");
    expect(safe?.force).toEqual({ offline: true });
    expect(safe?.flags.some((f) => f.name === "download")).toBe(false);
    const cargo = parseHelpText("Usage: build [OPTIONS]\n\nOptions:\n  --offline\n      Run without accessing the network\n");
    expect(singleCommandSafety(cargo, "Build the project")).toBeUndefined();
  });
  it("parses a spaced <label> and a bare UPPERCASE word as positionals", () => {
    expect(parseHelpText("Usage:\tjq [options] <jq filter> [file...]\n").positionals.map((p) => [p.name, p.optional])).toEqual([["jq_filter", false], ["file", true]]);
    expect(parseHelpText("usage:\n    http [METHOD] URL [REQUEST_ITEM ...]\n").positionals.map((p) => [p.name, p.optional])).toEqual([["method", true], ["url", true], ["request_item", true]]);
  });
});

describe("cache", () => {
  it("parses a big YAML spec once and reads it back from the cache", () => {
    const body = Array.from({ length: 2500 }, (_, i) => `  /p${i}:\n    get:\n      operationId: op${i}\n      responses: {}\n`).join("");
    const text = `openapi: 3.0.0\npaths:\n${body}`;
    expect(text.length).toBeGreaterThan(50_000);
    const a = parseSpecText(text);
    const b = parseSpecText(text);
    expect(Object.keys(b!.paths as object)).toHaveLength(2500);
    expect(b).toEqual(a);
    expect(cacheGet("spec", "nope")).toBeUndefined();
  });
});
