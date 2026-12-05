import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import type { JsonSchema, JsonSchemaProperty, RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import type { Surface } from "./types.js";

type Obj = Record<string, unknown>;

type Param = {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required?: boolean;
  description?: string;
  schema?: Obj;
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
const MAX_SPEC_BYTES = 8 * 1024 * 1024;

/** Find candidate spec files: conventional names anywhere, test fixtures last. */
export function findSpecFiles(root: string): string[] {
  const out: string[] = [];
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
        st = statSync(abs);
      } catch {
        continue;
      }
      seen++;
      if (st.isDirectory()) stack.push(abs);
      else if (SPEC_NAME.test(e) && st.size <= MAX_SPEC_BYTES) out.push(abs);
    }
  }
  const rank = (p: string) => (/(^|\/)(tests?|fixtures?|__tests__|examples?)\//i.test(relative(root, p)) ? 1 : 0);
  return out.sort((a, b) => rank(a) - rank(b) || a.length - b.length);
}

export function parseSpecText(text: string): Obj | null {
  try {
    const doc = text.trimStart().startsWith("{") ? JSON.parse(text) : parseYaml(text);
    if (doc && typeof doc === "object" && ("openapi" in doc || "swagger" in doc) && "paths" in doc) return doc as Obj;
  } catch {
    /* not a spec */
  }
  return null;
}

function resolveRef(doc: Obj, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let cur: unknown = doc;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Obj)[part];
  }
  return cur;
}

/** Inline local $refs with a depth cap so recursive schemas terminate. */
export function deref(doc: Obj, value: unknown, depth = 0, stack: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v) => deref(doc, v, depth, stack));
  if (!value || typeof value !== "object") return value;
  const o = value as Obj;
  if (typeof o.$ref === "string") {
    const ref = o.$ref;
    if (depth > 8 || stack.includes(ref)) return { type: "object", description: `(recursive ${ref.split("/").pop()})` };
    return deref(doc, resolveRef(doc, ref) ?? {}, depth + 1, [...stack, ref]);
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "example" || k === "examples" || k === "xml" || k === "externalDocs") continue;
    out[k] = deref(doc, v, depth, stack);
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

function servers(doc: Obj): string[] {
  const list = (doc.servers as Obj[] | undefined)?.map((s) => String(s.url ?? "")).filter(Boolean) ?? [];
  if (!list.length && typeof doc.host === "string") {
    const scheme = (doc.schemes as string[] | undefined)?.[0] ?? "https";
    list.push(`${scheme}://${doc.host}${(doc.basePath as string) ?? ""}`);
  }
  return list;
}

export function extractOperations(doc: Obj, file: string): OpenApiDoc {
  const schemes = securitySchemes(doc);
  const authHeaders = new Set(schemes.filter((s) => s.in === "header" && s.name).map((s) => s.name!.toLowerCase()));
  authHeaders.add("authorization");
  const globalSec = Array.isArray(doc.security) && (doc.security as unknown[]).length > 0;
  const paths = (doc.paths ?? {}) as Record<string, Obj>;
  const ops: OpenApiOperation[] = [];
  const used = new Set<string>();

  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    const shared = ((item.parameters as unknown[]) ?? []).map((p) => deref(doc, p) as Param);
    for (const method of METHODS) {
      const op = item[method] as Obj | undefined;
      if (!op || typeof op !== "object") continue;
      const own = ((op.parameters as unknown[]) ?? []).map((p) => deref(doc, p) as Param);
      const byKey = new Map<string, Param>();
      for (const p of [...shared, ...own]) if (p?.name && p.in) byKey.set(`${p.in}:${p.name}`, p);
      const params = [...byKey.values()].filter(
        (p) => p.in !== "cookie" && !(p.in === "header" && authHeaders.has(p.name.toLowerCase())),
      );
      // Swagger 2 body parameter
      let bodySchema: Obj | undefined;
      let bodyRequired = false;
      const swaggerBody = [...byKey.values()].find((p) => (p.in as string) === "body") as (Param & { schema?: Obj }) | undefined;
      if (swaggerBody) {
        bodySchema = swaggerBody.schema;
        bodyRequired = Boolean(swaggerBody.required);
      }
      const rb = deref(doc, op.requestBody) as Obj | undefined;
      if (rb?.content && typeof rb.content === "object") {
        const content = rb.content as Record<string, Obj>;
        const json = Object.entries(content).find(([ct]) => /json/i.test(ct)) ?? Object.entries(content)[0];
        bodySchema = (json?.[1]?.schema as Obj) ?? { type: "object" };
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
        params: params.filter((p) => (p.in as string) !== "body"),
        bodySchema,
        bodyRequired,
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

function inputSchemaFor(op: OpenApiOperation): JsonSchema {
  const properties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];
  for (const p of op.params) {
    const s = (p.schema ?? { type: "string" }) as Obj;
    const prop: JsonSchemaProperty = { ...s };
    if (p.description) prop.description = p.description;
    delete prop.title;
    properties[p.name] = prop;
    if (p.required || p.in === "path") required.push(p.name);
  }
  if (op.bodySchema) {
    const body = { ...op.bodySchema } as JsonSchemaProperty;
    body.description = (body.description as string | undefined) ?? "JSON request body";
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

export function buildRequest(
  op: OpenApiOperation,
  args: Record<string, unknown>,
  baseUrl: string,
): { url: string; init: { method: string; headers: Record<string, string>; body?: string }; query: URLSearchParams } {
  let path = op.path;
  const query = new URLSearchParams();
  const headers: Record<string, string> = { accept: "application/json, text/plain;q=0.9, */*;q=0.5" };
  for (const p of op.params) {
    const v = args[p.name];
    if (v === undefined || v === null) {
      if (p.in === "path") throw new Error(`Missing required path parameter "${p.name}"`);
      continue;
    }
    if (p.in === "path") path = path.replace(`{${p.name}}`, encodeURIComponent(String(v)));
    else if (p.in === "query") {
      if (Array.isArray(v)) v.forEach((x) => query.append(p.name, String(x)));
      else query.set(p.name, typeof v === "object" ? JSON.stringify(v) : String(v));
    } else if (p.in === "header") headers[p.name] = String(v);
  }
  let body: string | undefined;
  if (args.body !== undefined && op.bodySchema) {
    body = typeof args.body === "string" ? args.body : JSON.stringify(args.body);
    headers["content-type"] = "application/json";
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

export function resolveBaseUrl(api: OpenApiDoc, override?: string): string | undefined {
  if (override) return override;
  if (process.env.REPOMCP_BASE_URL) return process.env.REPOMCP_BASE_URL;
  return api.servers.find((s) => /^https?:\/\//i.test(s));
}

export function openApiSurface(
  api: OpenApiDoc,
  root: string,
  opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Surface {
  const baseUrl = resolveBaseUrl(api, opts.baseUrl);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  for (const op of api.operations) {
    const upper = op.method.toUpperCase();
    const mutates = !["GET", "HEAD", "OPTIONS"].includes(upper);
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
  if (!baseUrl) notes.push("No absolute server URL in the spec: calls need --base-url or REPOMCP_BASE_URL.");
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

/** Best spec in a repo: the parseable one with the most operations. */
export function loadBestSpec(root: string): OpenApiDoc | null {
  let best: OpenApiDoc | null = null;
  for (const file of findSpecFiles(root)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const doc = parseSpecText(text);
    if (!doc) continue;
    const api = extractOperations(doc, file);
    if (!best || api.operations.length > best.operations.length) best = api;
  }
  return best;
}
