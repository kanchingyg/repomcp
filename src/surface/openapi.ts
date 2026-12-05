import { closeSync, fstatSync, lstatSync, openSync, readSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { cacheGet, cachePut, sha } from "../cache.js";
import type { JsonSchema, JsonSchemaProperty, RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import type { Surface } from "./types.js";

// yaml costs ~30ms to load and most repos ship JSON or no spec, so load it on first use.
let yamlLib: typeof import("yaml") | undefined;
const parseYaml = (text: string): unknown => (yamlLib ??= createRequire(import.meta.url)("yaml") as typeof import("yaml")).parse(text);

type Obj = Record<string, unknown>;

type Param = {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required?: boolean;
  description?: string;
  schema?: Obj;
  /** Separator when an array is sent in one value (Swagger 2 csv/ssv/pipes, OpenAPI explode:false). */
  joiner?: string;
};

type SecurityScheme = {
  key: string;
  type: string;
  in?: string;
  name?: string;
  scheme?: string;
};

export type OpenApiOperation = {
  tool: string;
  method: string;
  path: string;
  summary: string;
  params: Param[];
  bodySchema?: Obj;
  bodyRequired: boolean;
  /** Media type the body is sent as. */
  bodyType?: string;
  needsAuth: boolean;
  tags: string[];
};

export type OpenApiDoc = {
  file: string;
  title?: string;
  version?: string;
  servers: string[];
  schemes: SecurityScheme[];
  operations: OpenApiOperation[];
};

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".wrangler", "vendor", ".venv", "venv", "__pycache__", "target"]);
const SPEC_NAME = /^(openapi|swagger|api-?spec|api)([.-][\w.-]*)?\.(json|ya?ml)$/i;
const MAX_FILES = 6000;
const MAX_SPEC_BYTES = 32 * 1024 * 1024;
const MAX_SNIFF_BYTES = 32 * 1024 * 1024;
/** Parse candidate specs best-first until this many bytes are read; a vendor repo ships many variants of one API and parsing each costs seconds. */
const MAX_PARSED_BYTES = 24 * 1024 * 1024;
// Oddly named files in test/mock dirs are fixtures, not the repo's API.
const TEST_DIR = /(^|\/)(tests?|testdata|fixtures?|__tests__|mocks?|__mocks__|e2e)\//i;
const DATA_FILE = /\.(json|ya?ml)$/i;
const SPEC_KEY = /(^|[\n{,])\s*"?(openapi|swagger)"?\s*:\s*"?[23]/;

/** Any json/yaml whose head declares an openapi/swagger version, whatever its name. */
export function looksLikeSpec(abs: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (SPEC_KEY.test(buf.toString("utf8", 0, n))) return true;
    // Tools that sort keys alphabetically (Stripe, Slack) put "openapi"/"swagger" last.
    const size = fstatSync(fd).size;
    if (size <= buf.length) return false;
    const m = readSync(fd, buf, 0, buf.length, size - buf.length);
    return SPEC_KEY.test(buf.toString("utf8", 0, m));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Find candidate spec files: conventional names anywhere, test fixtures last. */
export function findSpecFiles(root: string): string[] {
  const out: string[] = [];
  try {
    if (statSync(root).isFile()) return [root];
  } catch {
    return [];
  }
  const stack = [root];
  let seen = 0;
  while (stack.length && seen < MAX_FILES) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e) || e.startsWith(".")) continue;
      const abs = join(dir, e);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      seen++;
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(abs);
      else if (!st.isFile()) continue;
      else if (SPEC_NAME.test(e) ? st.size <= MAX_SPEC_BYTES : DATA_FILE.test(e) && st.size <= MAX_SNIFF_BYTES && !TEST_DIR.test(relative(root, abs)) && looksLikeSpec(abs)) out.push(abs);
    }
  }
  const rank = (p: string) => (/(^|\/)(tests?|fixtures?|__tests__|examples?|samples?|node_modules)\//i.test(relative(root, p)) ? 1 : 0);
  return out.sort((a, b) => rank(a) - rank(b) || a.length - b.length);
}

/** YAML is parsed once per file content: parsing a multi-MB spec costs seconds, reading its JSON form back costs milliseconds. */
const YAML_CACHE_MIN = 50_000;

function parseYamlCached(text: string): unknown {
  if (text.length < YAML_CACHE_MIN) return parseYaml(text);
  const key = `v1-${sha(text)}.json`;
  const hit = cacheGet("spec", key);
  if (hit) {
    try {
      return JSON.parse(hit);
    } catch {
      /* corrupt entry: parse again */
    }
  }
  const doc = parseYaml(text);
  try {
    cachePut("spec", key, JSON.stringify(doc));
  } catch {
    /* not JSON-representable (cycles, dates): skip caching */
  }
  return doc;
}

export function parseSpecText(text: string): Obj | null {
  try {
    const doc = text.trimStart().startsWith("{") ? JSON.parse(text) : parseYamlCached(text);
    if (doc && typeof doc === "object" && ("openapi" in doc || "swagger" in doc) && "paths" in doc) return doc as Obj;
  } catch {
    /* not a spec */
  }
  return null;
}

function resolvePointer(doc: unknown, frag: string): unknown {
  let cur: unknown = doc;
  if (!frag || frag === "/") return cur;
  for (const raw of frag.replace(/^\//, "").split("/")) {
    const part = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Obj)[part];
  }
  return cur;
}

/** Where a spec's refs live: its file, the repo root it must stay inside, and parsed files seen so far. */
export type RefCtx = { file: string; root: string; cache: Map<string, Obj | null> };

function loadRefFile(abs: string, ctx: RefCtx): Obj | null {
  if (ctx.cache.has(abs)) return ctx.cache.get(abs)!;
  let doc: Obj | null = null;
  try {
    const st = lstatSync(abs);
    if (st.isFile() && st.size <= MAX_SPEC_BYTES) {
      const text = readFileSync(abs, "utf8");
      doc = (text.trimStart().startsWith("{") || /\.json$/i.test(abs) ? JSON.parse(text) : parseYaml(text)) as Obj;
    }
  } catch {
    /* unreadable ref target */
  }
  ctx.cache.set(abs, doc);
  return doc;
}

/** Inline $refs (local, or relative files inside the repo) with a depth cap so recursive schemas terminate. */
export const MAX_DEREF_NODES = 20_000;

export function deref(doc: Obj, value: unknown, depth = 0, stack: string[] = [], ctx?: RefCtx, budget = { n: 0 }): unknown {
  if (++budget.n > MAX_DEREF_NODES) return { description: "(schema too large, truncated)" };
  if (Array.isArray(value)) return value.map((v) => deref(doc, v, depth, stack, ctx, budget));
  if (!value || typeof value !== "object") return value;
  const o = value as Obj;
  if (typeof o.$ref === "string") {
    const ref = o.$ref;
    const [filePart, frag = ""] = ref.split("#");
    let targetDoc = doc;
    let target: unknown;
    let nextCtx = ctx;
    let key = ref;
    if (filePart) {
      if (!ctx || /^[a-z]+:/i.test(filePart)) return { description: `(external ${ref})` };
      const abs = resolve(dirname(ctx.file), filePart);
      if (abs !== ctx.root && !abs.startsWith(ctx.root + sep)) return { description: `(ref outside repo ${ref})` };
      const loaded = loadRefFile(abs, ctx);
      if (!loaded) return {};
      targetDoc = loaded;
      nextCtx = { ...ctx, file: abs };
      key = `${abs}#${frag}`;
      target = resolvePointer(loaded, frag);
    } else target = resolvePointer(doc, frag);
    if (depth > 8 || stack.includes(key)) return { type: "object", description: `(recursive ${ref.split("/").pop()})` };
    return deref(targetDoc, target ?? {}, depth + 1, [...stack, key], nextCtx, budget);
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Obj).map(([pk, pv]) => [pk, deref(doc, pv, depth, stack, ctx, budget)]));
      continue;
    }
    if (k === "example" || k === "examples" || k === "xml" || k === "externalDocs") continue;
    out[k] = deref(doc, v, depth, stack, ctx, budget);
  }
  return out;
}

function snake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

/** Readable tool name: clean operationId, or method + path without version prefix. */
export function operationToolName(method: string, path: string, operationId?: string): string {
  const fromPath = () => {
    const segs = path
      .split("/")
      .filter(Boolean)
      .filter((s, i) => !(i === 0 && /^v\d+$/i.test(s)))
      .map((s) => (s.startsWith("{") ? `by_${s.slice(1, -1)}` : s));
    const base = snake(segs.join("_")) || "root";
    return method === "get" ? base : `${method}_${base}`;
  };
  if (!operationId) return fromPath();
  const id = snake(operationId);
  // Framework-generated ids (FastAPI: name_path_method) are long and noisy.
  if (id.endsWith(`_${method}`) || id.length > 48) return fromPath();
  return id;
}

function securitySchemes(doc: Obj): SecurityScheme[] {
  const comps = (doc.components as Obj | undefined)?.securitySchemes ?? doc.securityDefinitions;
  if (!comps || typeof comps !== "object") return [];
  return Object.entries(comps as Record<string, Obj>).map(([key, s]) => ({
    key,
    type: String(s.type ?? ""),
    in: s.in as string | undefined,
    name: s.name as string | undefined,
    scheme: s.scheme as string | undefined,
  }));
}

const SWAGGER_JOIN: Record<string, string> = { csv: ",", ssv: " ", tsv: "\t", pipes: "|" };

/** Server URLs with {variables} replaced by their default (or first enum value). */
export function servers(doc: Obj): string[] {
  const list = ((doc.servers as Obj[] | undefined) ?? [])
    .map((s) => {
      const vars = (s.variables ?? {}) as Record<string, Obj>;
      return String(s.url ?? "").replace(/\{(\w+)\}/g, (m, v: string) => String(vars[v]?.default ?? (vars[v]?.enum as unknown[] | undefined)?.[0] ?? m));
    })
    .filter(Boolean);
  if (!list.length && typeof doc.host === "string") {
    const scheme = (doc.schemes as string[] | undefined)?.[0] ?? "https";
    list.push(`${scheme}://${doc.host}${(doc.basePath as string) ?? ""}`);
  } else if (!list.length && typeof doc.basePath === "string") list.push(doc.basePath);
  return list;
}

/** A parameter's JSON schema: OpenAPI 3 nests it under `schema`, Swagger 2 puts type/enum/default on the parameter. */
function paramSchema(p: Param & Obj): Obj {
  if (p.schema) return p.schema;
  const out: Obj = {};
  for (const k of ["type", "format", "enum", "default", "items", "minimum", "maximum", "minLength", "maxLength", "pattern", "minItems", "maxItems"]) if (p[k] !== undefined) out[k] = p[k];
  if (out.type === "file") out.type = "string";
  return Object.keys(out).length ? out : { type: "string" };
}

const BODY_PREFERENCE = [/json/i, /x-www-form-urlencoded/i, /multipart/i, /./];

export function extractOperations(doc: Obj, file: string, root = dirname(file)): OpenApiDoc {
  const ctx: RefCtx = { file, root: resolve(root), cache: new Map() };
  const schemes = securitySchemes(doc);
  const authHeaders = new Set(schemes.filter((s) => s.in === "header" && s.name).map((s) => s.name!.toLowerCase()));
  authHeaders.add("authorization");
  const globalSec = Array.isArray(doc.security) && (doc.security as unknown[]).length > 0;
  const paths = (doc.paths ?? {}) as Record<string, Obj>;
  const ops: OpenApiOperation[] = [];
  const used = new Set<string>();
  const d = (v: unknown) => deref(doc, v, 0, [], ctx);

  for (const [path, rawItem] of Object.entries(paths)) {
    const item = (rawItem && "$ref" in rawItem ? d(rawItem) : rawItem) as Obj;
    if (!item || typeof item !== "object") continue;
    const shared = ((item.parameters as unknown[]) ?? []).map(d) as (Param & Obj)[];
    for (const method of METHODS) {
      const op = item[method] as Obj | undefined;
      if (!op || typeof op !== "object") continue;
      const own = ((op.parameters as unknown[]) ?? []).map(d) as (Param & Obj)[];
      const byKey = new Map<string, Param & Obj>();
      for (const p of [...shared, ...own]) if (p?.name && p.in) byKey.set(`${p.in}:${p.name}`, p);
      const all = [...byKey.values()];
      const params = all
        .filter((p) => !["cookie", "body", "formData"].includes(p.in as string) && !(p.in === "header" && authHeaders.has(p.name.toLowerCase())))
        .map((p) => {
          const schema = paramSchema(p);
          const joiner = p.explode === false ? "," : p.collectionFormat ? SWAGGER_JOIN[p.collectionFormat as string] : !p.schema && schema.type === "array" ? "," : undefined;
          return { ...p, schema, ...(joiner ? { joiner } : {}) } as Param;
        });
      let bodySchema: Obj | undefined;
      let bodyRequired = false;
      let bodyType: string | undefined;
      const swaggerBody = all.find((p) => (p.in as string) === "body");
      const formParams = all.filter((p) => (p.in as string) === "formData");
      const consumes = (op.consumes ?? doc.consumes) as string[] | undefined;
      if (swaggerBody) {
        bodySchema = swaggerBody.schema;
        bodyRequired = Boolean(swaggerBody.required);
        bodyType = consumes?.find((c) => /json/i.test(c)) ?? consumes?.[0] ?? "application/json";
      } else if (formParams.length) {
        bodySchema = {
          type: "object",
          properties: Object.fromEntries(formParams.map((p) => [p.name, { ...paramSchema(p), ...(p.type === "file" ? { format: "binary" } : {}), ...(p.description ? { description: p.description } : {}) }])),
          required: formParams.filter((p) => p.required).map((p) => p.name),
        };
        bodyRequired = formParams.some((p) => p.required);
        bodyType = formParams.some((p) => p.type === "file") || consumes?.some((c) => /multipart/i.test(c)) ? "multipart/form-data" : "application/x-www-form-urlencoded";
      }
      const rb = d(op.requestBody) as Obj | undefined;
      if (rb?.content && typeof rb.content === "object") {
        const content = rb.content as Record<string, Obj>;
        const types = Object.keys(content);
        const pick = BODY_PREFERENCE.map((re) => types.find((t) => re.test(t))).find(Boolean);
        bodyType = pick ?? "application/json";
        bodySchema = (pick && (content[pick]?.schema as Obj)) || { type: "object" };
        bodyRequired = Boolean(rb.required);
      }
      let name = operationToolName(method, path, op.operationId as string | undefined);
      for (let n = 2; used.has(name); n++) name = `${operationToolName(method, path, op.operationId as string | undefined)}_${n}`;
      used.add(name);
      const summary = String(op.summary ?? op.description ?? `${method.toUpperCase()} ${path}`).replace(/\s+/g, " ").trim();
      ops.push({
        tool: name,
        method,
        path,
        summary,
        params,
        bodySchema,
        bodyRequired,
        bodyType,
        needsAuth: Array.isArray(op.security) ? (op.security as unknown[]).length > 0 : globalSec,
        tags: (op.tags as string[]) ?? [],
      });
    }
  }

  const info = (doc.info ?? {}) as Obj;
  return {
    file,
    title: info.title as string | undefined,
    version: info.version as string | undefined,
    servers: servers(doc),
    schemes,
    operations: dropFormatVariants(ops),
  };
}

/** `/x.csv` duplicates `/x?format=csv`; keep the base operation only. */
function dropFormatVariants(ops: OpenApiOperation[]): OpenApiOperation[] {
  const keys = new Set(ops.map((o) => `${o.method} ${o.path}`));
  return ops.filter((o) => {
    const m = /^(.*)\.(csv|json|xml|txt)$/.exec(o.path);
    return !(m && keys.has(`${o.method} ${m[1]}`));
  });
}

function bodyHelp(type = "application/json"): string {
  if (/multipart/i.test(type)) return "Form fields as an object. A file field takes {filename, content} (text) or {filename, content_base64}.";
  if (/urlencoded/i.test(type)) return "Form fields as an object (sent as application/x-www-form-urlencoded).";
  return /json/i.test(type) ? "JSON request body" : `Request body (${type})`;
}

/** OpenAPI 3.0 and Swagger 2 write `exclusiveMinimum: true` next to `minimum`; JSON Schema wants the number itself. Rewritten in place (idempotent, so shared spec objects are safe). */
export function modernizeSchema(node: unknown, seen = new WeakSet<object>()): unknown {
  if (!node || typeof node !== "object" || seen.has(node)) return node;
  seen.add(node);
  const o = node as Record<string, unknown>;
  for (const [flag, bound] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
    if (typeof o[flag] === "boolean") {
      if (o[flag] && typeof o[bound] === "number") {
        o[flag] = o[bound];
        delete o[bound];
      } else delete o[flag];
    }
  }
  for (const v of Object.values(o)) modernizeSchema(v, seen);
  return o;
}

function inputSchemaFor(op: OpenApiOperation): JsonSchema {
  const properties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];
  for (const p of op.params) {
    const s = (p.schema ?? { type: "string" }) as Obj;
    const prop = { ...(modernizeSchema(s) as Obj) } as JsonSchemaProperty;
    if (p.description) prop.description = p.description;
    delete prop.title;
    properties[p.name] = prop;
    if (p.required || p.in === "path") required.push(p.name);
  }
  if (op.bodySchema) {
    const body = { ...(modernizeSchema(op.bodySchema) as Obj) } as JsonSchemaProperty;
    body.description = (body.description as string | undefined) ?? bodyHelp(op.bodyType);
    properties.body = body;
    if (op.bodyRequired) required.push("body");
  }
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

export type AuthConfig = { env: NodeJS.ProcessEnv };

/** Credential for a scheme: REPOMCP_AUTH_<SCHEME> first, then REPOMCP_AUTH. */
function credentialFor(scheme: SecurityScheme, env: NodeJS.ProcessEnv): string | undefined {
  return env[`REPOMCP_AUTH_${snake(scheme.key).toUpperCase()}`] ?? env.REPOMCP_AUTH;
}

export function applyAuth(
  schemes: SecurityScheme[],
  headers: Record<string, string>,
  query: URLSearchParams,
  env: NodeJS.ProcessEnv,
): string | undefined {
  for (const s of schemes) {
    const cred = credentialFor(s, env);
    if (!cred) continue;
    if (s.type === "apiKey" && s.name) {
      if (s.in === "query") query.set(s.name, cred);
      else if (s.in === "header") headers[s.name] = cred;
      else continue;
      return s.key;
    }
    if (s.type === "http" && /bearer/i.test(s.scheme ?? "")) {
      headers.Authorization = `Bearer ${cred}`;
      return s.key;
    }
    if (s.type === "http" && /basic/i.test(s.scheme ?? "")) {
      headers.Authorization = `Basic ${Buffer.from(cred).toString("base64")}`;
      return s.key;
    }
    if (s.type === "oauth2" || s.type === "openIdConnect") {
      headers.Authorization = `Bearer ${cred}`;
      return s.key;
    }
  }
  return undefined;
}

const scalar = (v: unknown): string => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));

export function formEncode(o: Obj): URLSearchParams {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x) => out.append(k, scalar(x)));
    else out.set(k, scalar(v));
  }
  return out;
}

export function multipart(o: Obj): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    const file = v as { filename?: string; content?: string; content_base64?: string };
    if (typeof v === "object" && !Array.isArray(v) && file.filename && (file.content !== undefined || file.content_base64 !== undefined)) {
      const bytes = file.content_base64 !== undefined ? Buffer.from(file.content_base64, "base64") : Buffer.from(file.content ?? "");
      fd.append(k, new Blob([bytes]), file.filename);
    } else (Array.isArray(v) ? v : [v]).forEach((x) => fd.append(k, scalar(x)));
  }
  return fd;
}

export function buildRequest(
  op: OpenApiOperation,
  args: Record<string, unknown>,
  baseUrl: string,
): { url: string; init: { method: string; headers: Record<string, string>; body?: string | FormData }; query: URLSearchParams } {
  let path = op.path;
  const query = new URLSearchParams();
  const headers: Record<string, string> = { accept: "application/json, text/plain;q=0.9, */*;q=0.5" };
  for (const p of op.params) {
    const v = args[p.name];
    if (v === undefined || v === null) {
      if (p.in === "path") throw new Error(`Missing required path parameter "${p.name}"`);
      continue;
    }
    if (p.in === "path") {
      if (/^\.{1,2}$/.test(String(v))) throw new Error(`Path parameter "${p.name}" may not be "." or ".." (it would climb out of the endpoint)`);
      path = path.replace(`{${p.name}}`, encodeURIComponent(String(v)));
    }
    else if (p.in === "query") {
      if (Array.isArray(v)) {
        if (p.joiner) query.set(p.name, v.join(p.joiner));
        else v.forEach((x) => query.append(p.name, String(x)));
      }
      else query.set(p.name, typeof v === "object" ? JSON.stringify(v) : String(v));
    } else if (p.in === "header") headers[p.name] = String(v);
  }
  let body: string | FormData | undefined;
  if (args.body !== undefined && op.bodySchema) {
    const type = op.bodyType ?? "application/json";
    const raw = args.body;
    if (typeof raw === "string" || typeof raw !== "object" || raw === null) {
      body = String(raw);
      headers["content-type"] = type;
    } else if (/urlencoded/i.test(type)) {
      body = formEncode(raw as Obj).toString();
      headers["content-type"] = type;
    } else if (/multipart/i.test(type)) {
      body = multipart(raw as Obj);
    } else {
      body = JSON.stringify(raw);
      headers["content-type"] = /json/i.test(type) ? type : "application/json";
    }
  }
  const url = baseUrl.replace(/\/+$/, "") + path;
  return { url, init: { method: op.method.toUpperCase(), headers, ...(body ? { body } : {}) }, query };
}

const MAX_BODY_CHARS = 60_000;

/** Extra request headers from REPOMCP_HEADERS (JSON object), for APIs with custom auth. */
export function extraHeaders(): Record<string, string> {
  try {
    return process.env.REPOMCP_HEADERS ? (JSON.parse(process.env.REPOMCP_HEADERS) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function makeHandler(op: OpenApiOperation, api: OpenApiDoc, baseUrl: string | undefined, fetchImpl: typeof fetch): ToolHandler {
  return async (args) => {
    if (!baseUrl) {
      return {
        error: "No base URL. Pass --base-url or set REPOMCP_BASE_URL (the spec declares no absolute server).",
        request: { method: op.method.toUpperCase(), path: op.path },
      };
    }
    const req = buildRequest(op, args, baseUrl);
    const authScheme = applyAuth(api.schemes, req.init.headers, req.query, process.env);
    Object.assign(req.init.headers, extraHeaders());
    const qs = req.query.toString();
    const url = qs ? `${req.url}?${qs}` : req.url;
    const res = await fetchImpl(url, { ...req.init, signal: AbortSignal.timeout(30_000) });
    const type = res.headers.get("content-type") ?? "";
    const text = await res.text();
    let body: unknown = text;
    if (/json/i.test(type)) {
      try {
        body = JSON.parse(text);
      } catch {
        /* keep text */
      }
    }
    if (typeof body === "string" && body.length > MAX_BODY_CHARS) body = `${body.slice(0, MAX_BODY_CHARS)}\n...[truncated ${body.length - MAX_BODY_CHARS} chars]`;
    const out: Record<string, unknown> = { status: res.status, ok: res.ok, body };
    if (!res.ok && (res.status === 401 || res.status === 403) && op.needsAuth && !authScheme) {
      out.hint = `This operation needs auth (${api.schemes.map((s) => s.key).join(", ") || "unspecified"}). Set REPOMCP_AUTH or REPOMCP_AUTH_<SCHEME>.`;
    }
    return out;
  };
}

/** Base URL: explicit override, env, an absolute server, or a relative server resolved against the URL the spec came from. */
export function resolveBaseUrl(api: OpenApiDoc, override?: string, specUrl?: string): string | undefined {
  if (override) return override;
  if (process.env.REPOMCP_BASE_URL) return process.env.REPOMCP_BASE_URL;
  const abs = api.servers.find((s) => /^https?:\/\//i.test(s));
  if (abs) return abs;
  if (!specUrl) return undefined;
  try {
    return new URL(api.servers[0] ?? "/", specUrl).href.replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

/** Last path segment of an RPC-style POST that only reads (`/institutions/get`, `/items.list`). Anything else stays a write. */
export const READ_VERB = /^(?:get|list|search|find|query|retrieve|lookup|describe|count|fetch|read)$|^[a-z]+[._](?:get|list|search|find|query|retrieve|lookup|describe|count|info)$/i;

export function openApiSurface(
  api: OpenApiDoc,
  root: string,
  opts: { baseUrl?: string; specUrl?: string; fetchImpl?: typeof fetch } = {},
): Surface {
  const baseUrl = resolveBaseUrl(api, opts.baseUrl, opts.specUrl);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  // RPC-style APIs (Plaid, Slack-like) send every call as POST; there the last path word says whether it only reads.
  const rpc = api.operations.length >= 5 && api.operations.filter((o) => o.method.toLowerCase() === "post").length >= api.operations.length * 0.8;
  for (const op of api.operations) {
    const upper = op.method.toUpperCase();
    const mutates = !["GET", "HEAD", "OPTIONS"].includes(upper) && !(rpc && upper === "POST" && READ_VERB.test(op.path.replace(/\/+$/, "").split("/").pop() ?? ""));
    const tag = op.tags[0] ? ` [${op.tags[0]}]` : "";
    tools.push({
      name: op.tool,
      description: `${op.summary}${tag} (${upper} ${op.path}${op.needsAuth ? ", needs auth" : ""})`,
      inputSchema: inputSchemaFor(op),
      mutates,
      annotations: {
        readOnlyHint: !mutates,
        destructiveHint: upper === "DELETE",
        idempotentHint: !mutates || upper === "PUT" || upper === "DELETE",
        openWorldHint: true,
      },
    });
    handlers[op.tool] = makeHandler(op, api, baseUrl, fetchImpl);
  }
  const notes: string[] = [];
  if (!baseUrl) notes.push(`No absolute server URL in the spec${api.servers[0] ? ` (it declares "${api.servers[0]}")` : ""}: calls need --base-url or REPOMCP_BASE_URL.`);
  if (api.schemes.length) notes.push(`Auth schemes: ${api.schemes.map((s) => `${s.key} (${s.type}${s.name ? ` ${s.in}:${s.name}` : ""}${s.scheme ? ` ${s.scheme}` : ""})`).join(", ")}. Credential from REPOMCP_AUTH or REPOMCP_AUTH_<SCHEME>.`);
  return {
    kind: "openapi",
    source: relative(root, api.file) || api.file,
    label: api.title ? `${api.title}${api.version ? ` ${api.version}` : ""}` : "OpenAPI",
    confidence: "high",
    executable: Boolean(baseUrl),
    baseUrl,
    auth: api.schemes.map((s) => s.key),
    tools,
    handlers,
    notes,
  };
}

/** Every parseable spec in a repo, best first: outside test/example dirs, then most operations. */
export function loadSpecs(root: string): OpenApiDoc[] {
  const refRoot = (() => {
    try {
      return statSync(root).isFile() ? dirname(root) : root;
    } catch {
      return root;
    }
  })();
  const isFixture = (f: string) => /(^|\/)(tests?|fixtures?|__tests__|examples?|samples?)\//i.test(relative(root, f));
  const specs: OpenApiDoc[] = [];
  // A .yaml next to a .json of the same name is the same spec in a slower format.
  const files = findSpecFiles(root);
  const stems = new Set(files.filter((f) => /\.json$/i.test(f)).map((f) => f.replace(/\.json$/i, "")));
  const candidates = files.filter((f) => !(/\.ya?ml$/i.test(f) && stems.has(f.replace(/\.ya?ml$/i, ""))));
  let parsedBytes = 0;
  for (const file of candidates) {
    if (parsedBytes > MAX_PARSED_BYTES) break;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
      parsedBytes += text.length;
    } catch {
      continue;
    }
    const doc = parseSpecText(text);
    if (doc) specs.push(extractOperations(doc, file, refRoot));
  }
  return specs.sort((a, b) => Number(isFixture(a.file)) - Number(isFixture(b.file)) || b.operations.length - a.operations.length);
}

export function loadBestSpec(root: string): OpenApiDoc | null {
  return loadSpecs(root)[0] ?? null;
}
