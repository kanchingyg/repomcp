import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { loadSpecs, openApiSurface } from "../src/surface/openapi.js";
import { refineSurface } from "../src/surface/essence.js";
import { sanitizeSchema } from "../src/surface/schema.js";
import { buildToolset } from "../src/surface/serve.js";

const require = createRequire(import.meta.url);
const Ajv = require("ajv");
const ajv = new Ajv({ strict: false, validateFormats: false });
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const CACHE = process.env.BENCH_CACHE ?? "/tmp/repomcp-bench-cache";

function checkTools(label: string, tools: { name: string; description: string; inputSchema: { type: string; properties?: Record<string, unknown>; required?: string[] } }[]) {
  const names = new Set<string>();
  const bad: string[] = [];
  for (const t of tools) {
    if (!NAME.test(t.name)) bad.push(`${label}: name ${t.name}`);
    if (names.has(t.name)) bad.push(`${label}: duplicate ${t.name}`);
    names.add(t.name);
    if (!t.description || t.description.length > 600) bad.push(`${label}: description of ${t.name} is ${t.description?.length} chars`);
    if (t.inputSchema.type !== "object" || !ajv.validateSchema(t.inputSchema)) bad.push(`${label}: bad schema ${t.name}: ${ajv.errorsText(ajv.errors)}`);
    for (const r of t.inputSchema.required ?? []) if (!(r in (t.inputSchema.properties ?? {}))) bad.push(`${label}: ${t.name} requires ${r} which is not a property`);
  }
  return bad;
}

// Every spec in the bench cache (skipped where the cache is absent).
const dirs = existsSync(CACHE) ? readdirSync(CACHE).filter((d) => !d.endsWith(".lock")) : [];
describe.skipIf(!dirs.length)("bench-cache specs", () => {
  it("emit valid schemas, unique bounded names and bounded descriptions, listed and in the 8k profile", { timeout: 300_000 }, () => {
    const bad: string[] = [];
    let specs = 0;
    for (const d of dirs) {
      for (const doc of loadSpecs(join(CACHE, d)).filter((x) => x.operations.length)) {
        specs++;
        const s = refineSurface(openApiSurface(doc, join(CACHE, d), { baseUrl: "http://x.test" }));
        bad.push(...checkTools(d, s.tools));
        for (const budget of [undefined, 8000]) bad.push(...checkTools(`${d} (budget ${budget ?? "none"})`, buildToolset(s, { budget }).listed));
      }
    }
    expect(specs).toBeGreaterThan(0);
    expect(bad.slice(0, 20)).toEqual([]);
  });
});

// Random junk in every keyword position must come out as a valid schema.
function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
describe("sanitizeSchema", () => {
  it("turns arbitrary keyword values into a schema that validates", () => {
    const r = rng(7);
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
    const junk = (): unknown => pick<unknown>([[], {}, "", "x", "file", "[", 0, -1, 1.5, true, false, null, ["a", "a"], [1, "1"], ["string", "string"], ["integer", "weird"]]);
    const keys = ["type", "enum", "required", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "minItems", "maxItems", "items", "properties", "allOf", "anyOf", "oneOf", "additionalProperties", "format", "uniqueItems", "description", "not"];
    const gen = (depth: number): Record<string, unknown> => {
      const o: Record<string, unknown> = {};
      for (const k of keys) {
        if (r() > 0.25) continue;
        o[k] = depth > 0 && r() < 0.4 ? (k === "properties" ? { a: gen(depth - 1), b: junk() } : k === "allOf" || k === "anyOf" || k === "oneOf" ? [gen(depth - 1), junk()] : gen(depth - 1)) : junk();
      }
      return o;
    };
    const bad: string[] = [];
    for (let i = 0; i < 3000; i++) {
      const s = sanitizeSchema({ type: "object", properties: { p: gen(3) } } as Record<string, unknown>);
      if (!ajv.validateSchema(s)) bad.push(`${JSON.stringify(s)} ${ajv.errorsText(ajv.errors)}`);
      if (bad.length > 3) break;
    }
    expect(bad).toEqual([]);
  });
  it("drops an empty enum and leaves a good schema alone", () => {
    expect(sanitizeSchema({ type: "string", enum: [] })).toEqual({ type: "string" });
    const good = { type: "object", properties: { a: { type: "integer", minimum: 1, enum: [1, 2] } }, required: ["a"] };
    expect(sanitizeSchema(structuredClone(good))).toEqual(good);
  });
});
