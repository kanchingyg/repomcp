import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildRequest, extractOperations, findSpecFiles, formEncode, loadSpecs, multipart, openApiSurface, resolveBaseUrl, servers } from "../src/surface/openapi.js";
import { detectRepo } from "../src/surface/detect.js";
import { cleanDescription, refineTools } from "../src/surface/essence.js";

const tmp = () => mkdtempSync(join(tmpdir(), "repomcp-t-"));

describe("spec discovery", () => {
    it("finds a spec by content when the file is not named openapi", () => {
        const d = tmp();
        writeFileSync(join(d, "contract.yaml"), "openapi: 3.0.1\ninfo: {title: X, version: '1'}\npaths:\n  /a:\n    get: {summary: A}\n");
        writeFileSync(join(d, "other.yaml"), "name: nope\n");
        writeFileSync(join(d, "pkg.json"), '{"name":"x"}');
        expect(findSpecFiles(d).map((f) => f.split("/").pop())).toEqual(["contract.yaml"]);
    });
    it("ranks specs outside examples first and lists several", () => {
        const d = tmp();
        mkdirSync(join(d, "examples"));
        const spec = (n: number) => `openapi: 3.0.0\npaths:\n${Array.from({ length: n }, (_, i) => `  /p${i}:\n    get: {}\n`).join("")}`;
        writeFileSync(join(d, "examples", "big.yaml"), spec(5));
        writeFileSync(join(d, "api.yaml"), spec(2));
        const specs = loadSpecs(d);
        expect(specs.map((s) => s.operations.length)).toEqual([2, 5]);
    });
});

describe("refs and schemas", () => {
    it("inlines relative file refs and refuses paths outside the repo", () => {
        const d = tmp();
        writeFileSync(join(d, "pet.yaml"), "type: object\nproperties:\n  name: {type: string, enum: [a, b], default: a}\n");
        const file = join(d, "spec.yaml");
        const doc = {
            openapi: "3.0.0",
            paths: {
                "/pets": {
                    post: { requestBody: { content: { "application/json": { schema: { $ref: "pet.yaml" } } } } },
                    put: { requestBody: { content: { "application/json": { schema: { $ref: "../../etc/passwd" } } } } },
                },
            },
        };
        const api = extractOperations(doc, file, d);
        const post = api.operations.find((o) => o.method === "post")!;
        expect(post.bodySchema).toMatchObject({ properties: { name: { enum: ["a", "b"], default: "a" } } });
        expect(JSON.stringify(api.operations.find((o) => o.method === "put")!.bodySchema)).toContain("outside repo");
    });
    it("keeps type, enum and default of Swagger 2 parameters", () => {
        const doc = {
            swagger: "2.0",
            host: "h.example",
            basePath: "/v1",
            paths: { "/x": { get: { parameters: [{ name: "kind", in: "query", type: "string", enum: ["a", "b"], default: "a" }, { name: "ids", in: "query", type: "array", items: { type: "integer" }, collectionFormat: "csv" }] } } },
        };
        const api = extractOperations(doc, "/s.json", "/");
        const tool = openApiSurface(api, "/").tools[0];
        expect(tool.inputSchema.properties).toMatchObject({ kind: { type: "string", enum: ["a", "b"], default: "a" }, ids: { type: "array" } });
        expect(buildRequest(api.operations[0], { ids: [1, 2] }, "https://h").query.get("ids")).toBe("1,2");
        expect(api.servers).toEqual(["https://h.example/v1"]);
    });
});

describe("servers", () => {
    it("fills server variables with defaults", () => {
        expect(servers({ servers: [{ url: "https://{env}.x.io/{v}", variables: { env: { default: "api" }, v: { enum: ["v2"] } } }] })).toEqual(["https://api.x.io/v2"]);
    });
    it("resolves a relative server against the spec URL", () => {
        const api = extractOperations({ openapi: "3.0.0", servers: [{ url: "/api/v3" }], paths: {} }, "/s", "/");
        expect(resolveBaseUrl(api, undefined, "https://petstore.example/openapi.json")).toBe("https://petstore.example/api/v3");
        expect(resolveBaseUrl(api)).toBeUndefined();
    });
});

describe("request bodies", () => {
    const op = (bodyType: string) => ({ tool: "t", method: "post", path: "/x", summary: "", params: [], bodySchema: { type: "object" }, bodyRequired: false, bodyType, needsAuth: false, tags: [] });
    it("encodes urlencoded bodies", () => {
        const r = buildRequest(op("application/x-www-form-urlencoded"), { body: { a: "1", b: ["x", "y"], c: { k: 1 } } }, "https://h");
        expect(r.init.body).toBe("a=1&b=x&b=y&c=%7B%22k%22%3A1%7D");
        expect(r.init.headers["content-type"]).toBe("application/x-www-form-urlencoded");
        expect(formEncode({ n: null }).toString()).toBe("");
    });
    it("builds multipart with files and leaves content-type to fetch", () => {
        const r = buildRequest(op("multipart/form-data"), { body: { title: "t", doc: { filename: "a.txt", content: "hi" } } }, "https://h");
        const fd = r.init.body as FormData;
        expect(fd.get("title")).toBe("t");
        expect((fd.get("doc") as File).name).toBe("a.txt");
        expect(r.init.headers["content-type"]).toBeUndefined();
        expect(multipart({}).has("x")).toBe(false);
    });
    it("picks json over form bodies and records the type", () => {
        const doc = { openapi: "3.0.0", paths: { "/x": { post: { requestBody: { content: { "application/x-www-form-urlencoded": { schema: { type: "object" } }, "application/json": { schema: { type: "object" } } } } } } } };
        expect(extractOperations(doc, "/s", "/").operations[0].bodyType).toBe("application/json");
    });
    it("maps Swagger 2 formData params to a multipart body", () => {
        const doc = { swagger: "2.0", paths: { "/up": { post: { parameters: [{ name: "f", in: "formData", type: "file", required: true }, { name: "n", in: "formData", type: "string" }] } } } };
        const o = extractOperations(doc, "/s", "/").operations[0];
        expect(o.bodyType).toBe("multipart/form-data");
        expect(o.bodyRequired).toBe(true);
    });
});

describe("detectRepo with several specs", () => {
    it("serves the best and lists the others as skipped", async () => {
        const d = tmp();
        writeFileSync(join(d, "a.yaml"), "openapi: 3.0.0\nservers: [{url: 'https://a.io'}]\npaths:\n  /one:\n    get: {}\n  /two:\n    get: {}\n");
        writeFileSync(join(d, "b.yaml"), "openapi: 3.0.0\npaths:\n  /z:\n    get: {}\n");
        const v = await detectRepo(d);
        expect(v.primary?.tools).toHaveLength(2);
        expect(v.skipped.map((s) => s.source)).toEqual(["b.yaml"]);
    });
});

describe("tool essence", () => {
    const t = (name: string, description: string, mutates = false) => ({ name, description, inputSchema: { type: "object" as const, properties: {} }, mutates });
    it("keeps one sentence and the call facts", () => {
        expect(cleanDescription("Lists <b>pets</b>. Long [docs](http://x) text goes on and on. (GET /pets, needs auth)", "x")).toBe("Lists pets (GET /pets, needs auth)");
    });
    it("drops self-describing endpoints, cli plumbing and duplicates", () => {
        const { tools, dropped } = refineTools([t("spec", "Spec (GET /openapi.json)"), t("cli_x_help", "help"), t("a", "A (GET /a)"), t("b", "B (GET /a, needs auth)"), t("c", "C (GET /c)")]);
        expect(tools.map((x) => x.name)).toEqual(["a", "c"]);
        expect(dropped).toHaveLength(3);
    });
    it("sets honest effect hints and strips help/version flags", () => {
        const [rm, w, r] = refineTools([
            { ...t("cli_x_rm", "Remove things", true), inputSchema: { type: "object", properties: { help: { type: "boolean" }, path: { type: "string", title: "P" } }, required: ["help", "path"] } },
            t("post_x", "Write (POST /x)", true),
            t("get_x", "Read (GET /x)"),
        ]).tools;
        expect(rm.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
        expect(rm.inputSchema.properties).toEqual({ path: { type: "string" } });
        expect(rm.inputSchema.required).toEqual(["path"]);
        expect(w.annotations?.destructiveHint).toBe(false);
        expect(r.annotations?.readOnlyHint).toBe(true);
    });
});
