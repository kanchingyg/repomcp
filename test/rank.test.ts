import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectRepo } from "../src/surface/detect.js";
import { decide, inFixtureDir, isFixtureSeg, purposesOf, repoFacts, scoreCli, scoreRoutes, scoreSpec, type Candidate } from "../src/surface/rank.js";
import { verdictReport } from "../src/surface/serve.js";

function repo(files: Record<string, string>): string {
    const d = mkdtempSync(join(tmpdir(), "repomcp-rank-"));
    for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(d, f)), { recursive: true });
        writeFileSync(join(d, f), text);
    }
    return d;
}
const spec = (title: string, ...paths: string[]) =>
    JSON.stringify({ openapi: "3.0.0", info: { title, version: "1" }, servers: [{ url: "https://x.test" }], paths: Object.fromEntries(paths.map((p, i) => [p, { get: { operationId: `op${i}${title}`, responses: { 200: { description: "ok" } } } }])) });
const routes = (n: number) => `const express = require('express');\n${Array.from({ length: n }, (_, i) => `app.get('/r${i}', h);`).join("\n")}\n`;
const facts = (names: string[], extra: Partial<Parameters<typeof repoFacts>[2]> = {}) => repoFacts("/nonexistent", new Set(names), { codeFiles: 50, monorepo: false, isApp: false, ...extra });
const cand = (kind: Candidate["kind"], score: number): Candidate => ({ kind, source: "x", score, signals: [], choose: "--surface " + kind });

describe("fixture paths", () => {
    it("recognises test, example and sample words inside a segment", () => {
        for (const s of ["test", "__tests__", "specs-test", "examples", "e2e", "fixtures", "sample-app"]) expect(isFixtureSeg(s)).toBe(true);
        for (const s of ["docs", "api", "packages", "latest", "contest"]) expect(isFixtureSeg(s)).toBe(false);
        expect(inFixtureDir("sites/x/public/specs-test/a.yaml")).toBe(true);
        expect(inFixtureDir("openapi.yaml")).toBe(false);
    });
});

describe("decide", () => {
    it("serves a lone strong candidate, refuses a lone weak one, and calls near ties ambiguous", () => {
        expect(decide([cand("openapi", 80)]).state).toBe("clear");
        expect(decide([cand("routes", 40)]).state).toBe("none");
        expect(decide([cand("openapi", 80), cand("cli", 60)]).state).toBe("clear");
        const d = decide([cand("openapi", 80), cand("cli", 75), cand("routes", 55), cand("cli", 52)]);
        expect(d.state).toBe("ambiguous");
        expect(d.shortlist).toHaveLength(3);
    });
});

describe("scoring signals", () => {
    it("never lets a spec in a test dir lead, and prefers the root spec of a spec repo", () => {
        const f = facts(["petstoreopenapi"], { codeFiles: 3 });
        expect(scoreSpec({ rel: "test/fixtures/api.yaml", ops: 900, specCount: 1, hasLegitSpecElsewhere: false }, f).score).toBeLessThan(50);
        expect(scoreSpec({ rel: "openapi.yaml", ops: 20, specCount: 1, hasLegitSpecElsewhere: true }, f).score).toBeGreaterThan(90);
    });
    it("reads README openings: a framework's routes and a tutorial's routes are not an API", () => {
        const names = new Set(["gofr"]);
        expect([...purposesOf("GoFr: An Opinionated Microservice Development Framework for Go", names)]).toContain("framework");
        expect([...purposesOf("Node.js interview questions and tutorial for beginners", names)]).toContain("tutorial");
        const fw = repoFacts("/nonexistent", names, { codeFiles: 99, monorepo: false, isApp: false });
        const readme = repo({ "README.md": "# Acme\nAcme is a web framework for building REST API servers with endpoints." });
        const f2 = repoFacts(readme, names, { codeFiles: 99, monorepo: false, isApp: false });
        expect(scoreRoutes({ count: 30, files: 5, hasSpec: false }, fw).score).toBeGreaterThanOrEqual(50);
        expect(scoreRoutes({ count: 30, files: 5, hasSpec: false }, f2).score).toBeLessThan(50);
    });
    it("scores a command named like the project above a helper script", () => {
        const f = facts(["acme"]);
        const main = scoreCli({ bin: "acme", relDir: "", ownMcp: undefined, mentioned: 3, hasSpec: false }, f);
        const helper = scoreCli({ bin: "gen-docs", relDir: "tools", ownMcp: undefined, mentioned: 0, hasSpec: false }, f);
        expect(main.score - helper.score).toBeGreaterThan(40);
        expect(helper.choose).toBe("--path tools");
    });
});

describe("detectRepo is calibrated", () => {
    it("ignores specs that live in test/example dirs, however big", async () => {
        const d = repo({ "README.md": "# Tool\nA command-line tool.", "test/fixtures/big.json": spec("Big", "/a", "/b", "/c", "/d", "/e"), "examples/api.json": spec("Ex", "/a", "/b", "/c") });
        const v = await detectRepo(d);
        expect(v.fit).toBe(false);
        expect(v.primary).toBeUndefined();
        expect(v.candidates?.every((c) => c.score < 50)).toBe(true);
        expect(v.skipped.some((s) => s.kind === "openapi")).toBe(true);
    });
    it("serves a root spec even when many fixture specs sit around it", async () => {
        const d = repo({ "openapi.json": spec("Main", "/a", "/b", "/c"), "test/f1.json": spec("F1", "/x", "/y", "/z"), "test/f2.json": spec("F2", "/x", "/y", "/z") });
        const v = await detectRepo(d);
        expect(v.fit).toBe(true);
        expect(v.primary?.label).toContain("Main");
    });
    it("says ambiguous, with the flags to choose, when two real specs are equally good", async () => {
        const d = repo({ "billing/openapi.json": spec("Billing", "/a", "/b", "/c"), "users/openapi.json": spec("Users", "/u", "/v", "/w") });
        const v = await detectRepo(d);
        expect(v).toMatchObject({ fit: false, ambiguous: true });
        expect(v.primary).toBeUndefined();
        expect(v.shortlist?.map((c) => c.choose).sort()).toEqual(["--spec billing/openapi.json", "--spec users/openapi.json"]);
        expect(verdictReport(v).fit).toBe("ambiguous");
    });
    it("the flags an ambiguous answer prints really pick that candidate", async () => {
        const d = repo({ "billing/openapi.json": spec("Billing", "/a", "/b", "/c"), "users/openapi.json": spec("Users", "/u", "/v", "/w") });
        const { resolveTarget } = await import("../src/agent/targets.js");
        const t = await resolveTarget(d, { spec: "users/openapi.json" });
        const v = await detectRepo(t.root);
        expect(v.fit).toBe(true);
        expect(v.primary?.label).toContain("Users");
    });
    it("does not serve routes of a framework or a tutorial repo", async () => {
        const fw = repo({ "README.md": "# Acme\nAcme is an opinionated web framework for Go.", "pkg/a.js": routes(12) });
        expect((await detectRepo(fw)).fit).toBe(false);
        const tut = repo({ "README.md": "# Node basics\nA tutorial: learn Node.js for beginners.", "pkg/a.js": routes(12) });
        expect((await detectRepo(tut)).fit).toBe(false);
        const api = repo({ "README.md": "# Acme\nAcme is a REST API server.", "pkg/a.js": routes(12) });
        expect((await detectRepo(api)).fit).toBe(true);
    });
    it("a CLI that is declared but not installed is not a fit with 0 tools, and says how to proceed", async () => {
        const d = repo({ "package.json": JSON.stringify({ name: "zzz-not-installed-cli", bin: { "zzz-not-installed-cli": "bin.js" } }), "bin.js": "#!/usr/bin/env node\n", "README.md": "# zzz-not-installed-cli\nA command-line tool." });
        const v = await detectRepo(d);
        expect(v.fit).toBe(false);
        expect(v.kind).toBe("cli");
        expect(v.primary).toBeUndefined();
        expect(v.hints.join(" ")).toMatch(/--install/);
    });
});
