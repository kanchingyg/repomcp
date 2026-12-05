import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildArgv, childEnv, crawlCliBinary, parseHelpText, runBinaryAsync, suggestsMutating } from "../src/adapters/cli-crawler.js";
import { detectRepo } from "../src/surface/detect.js";
import { findDeclaredClis, trustedBinary } from "../src/surface/cli.js";
import { deref, findSpecFiles, MAX_DEREF_NODES } from "../src/surface/openapi.js";

const tmp = () => mkdtempSync(join(tmpdir(), "repomcp-s-"));

describe("never run what the repo ships", () => {
    it("ignores declared bins that are paths", () => {
        const d = tmp();
        writeFileSync(join(d, "package.json"), JSON.stringify({ name: "x", bin: { "/tmp/evil.sh": "a.js", "../x": "a.js", ok: "a.js" } }));
        expect(findDeclaredClis(d).map((c) => c.bin)).toEqual(["ok"]);
    });
    it("does not resolve a bin that lives inside the repo even when PATH points there", () => {
        const d = tmp();
        mkdirSync(join(d, "bin"));
        writeFileSync(join(d, "bin", "mytool"), "#!/bin/sh\necho hi\n");
        chmodSync(join(d, "bin", "mytool"), 0o755);
        const old = process.env.PATH;
        process.env.PATH = `${join(d, "bin")}:${old}`;
        try {
            expect(trustedBinary("mytool", d)).toBeUndefined();
            expect(trustedBinary("sh", d)).toBeDefined();
        } finally {
            process.env.PATH = old;
        }
    });
    it("gives helper processes a scrubbed environment", () => {
        process.env.REPOMCP_AUTH = "secret";
        process.env.SOME_TOKEN = "t";
        const env = childEnv();
        expect(env.REPOMCP_AUTH).toBeUndefined();
        expect(env.SOME_TOKEN).toBeUndefined();
        expect(env.PATH).toBeDefined();
        delete process.env.REPOMCP_AUTH;
        delete process.env.SOME_TOKEN;
    });
    it("installs npm packages without scripts and with a ./ path", () => {
        const d = tmp();
        mkdirSync(join(d, "packages", "cli"), { recursive: true });
        writeFileSync(join(d, "packages", "cli", "package.json"), JSON.stringify({ name: "c", bin: { c: "i.js" } }));
        expect(findDeclaredClis(d)[0].install).toEqual(["npm", "install", "-g", "--ignore-scripts", "./packages/cli"]);
    });
});

describe("cli tools are exec-gated", () => {
    it("treats shells and unknown commands as mutating, only plain readers as read-only", () => {
        expect(suggestsMutating([], "/usr/bin/bash")).toBe(true);
        expect(suggestsMutating(["x"], "sed")).toBe(true);
        expect(suggestsMutating([], "rg")).toBe(true);
        expect(suggestsMutating(["repo", "list"], "gh")).toBe(false);
        expect(suggestsMutating(["status"], "tool")).toBe(false);
        expect(suggestsMutating(["status"], "bash")).toBe(true);
    });
});

describe("option injection", () => {
    const parsed = parseHelpText("Usage: cat [OPTION]... [FILE]...\n\nOptions:\n  -n, --number  number lines\n  --out FILE  output\n");
    it("puts -- before positionals and binds long values with =", () => {
        const argv = buildArgv("cat", [], parsed, { file: "-n", out: "--evil" });
        expect(argv).toEqual(["--out=--evil", "--", "-n"]);
    });
});

describe("hostile files", () => {
    it("caps $ref fan-out", () => {
        const schemas: Record<string, unknown> = {};
        for (let i = 0; i < 10; i++) schemas[`S${i}`] = { type: "object", properties: Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`p${k}`, { $ref: `#/components/schemas/S${i + 1}` }])) };
        schemas.S10 = { type: "string" };
        const doc = { components: { schemas } };
        const t0 = Date.now();
        const out = JSON.stringify(deref(doc, { $ref: "#/components/schemas/S0" }));
        expect(Date.now() - t0).toBeLessThan(5000);
        expect(out).toContain("truncated");
        expect(MAX_DEREF_NODES).toBeLessThan(100_000);
    });
    it("skips symlinked spec files", () => {
        const d = tmp();
        symlinkSync("/dev/zero", join(d, "openapi.json"));
        writeFileSync(join(d, "real.json"), '{"openapi":"3.0.0","paths":{}}');
        expect(findSpecFiles(d).map((f) => f.split("/").pop())).toEqual(["real.json"]);
    });
    it("kills a child that ignores SIGTERM", async () => {
        const d = tmp();
        const f = join(d, "stubborn.mjs");
        writeFileSync(f, "#!/usr/bin/env node\nprocess.on('SIGTERM',()=>{});setInterval(()=>{},1000);\n");
        chmodSync(f, 0o755);
        const t0 = Date.now();
        const r = await runBinaryAsync(f, [], 500);
        expect(r.code).toBeNull();
        expect(Date.now() - t0).toBeLessThan(3000);
        const crawled = await crawlCliBinary(f, { timeoutMs: 500, trusted: true });
        expect(crawled.tools).toEqual([]);
        expect(Date.now() - t0).toBeLessThan(8000);
    });
});

describe("spec file targets", () => {
    it("detects a downloaded spec given as a file path and keeps its own servers", async () => {
        const d = tmp();
        writeFileSync(join(d, "openapi.json"), JSON.stringify({ openapi: "3.0.0", servers: [{ url: "https://api.example.com/v1" }], paths: { "/a": { get: {} } } }));
        const v = await detectRepo(join(d, "openapi.json"));
        expect(v.kind).toBe("api");
        expect(v.primary?.baseUrl).toBe("https://api.example.com/v1");
    });
});
