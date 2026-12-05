import { discoverApiRoutes } from "../adapters/api-routes.js";
import type { JsonSchemaProperty, RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import { buildRequest, operationToolName, type OpenApiOperation } from "./openapi.js";
import type { Surface } from "./types.js";

const STATIC_DESC = /^\[static\] (?:Next\.js )?([A-Z]+) (\S+) \(([^)]+)\)/;
const NOISE_FILE = /(^|\/)(\.?tmp|\.wrangler|tests?|__tests__|e2e|fixtures?|examples?|scripts?|mocks?)\//i;

export type StaticRoute = { method: string; path: string; file: string };

/** Routes found by scanning framework calls (Express/Hono/FastAPI/Next), minus test and generated code. */
export async function findStaticRoutes(root: string): Promise<StaticRoute[]> {
  const d = await discoverApiRoutes(root);
  const out: StaticRoute[] = [];
  const seen = new Set<string>();
  for (const t of d.tools) {
    const m = STATIC_DESC.exec(t.description);
    if (!m) continue;
    const [, method, path, file] = m;
    if (NOISE_FILE.test(file) || path === "*" || path.includes("*")) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path, file });
  }
  return out;
}

function headersFromEnv(): Record<string, string> {
  try {
    return process.env.REPOMCP_HEADERS ? (JSON.parse(process.env.REPOMCP_HEADERS) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function routesSurface(routes: StaticRoute[], opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): Surface {
  const baseUrl = opts.baseUrl ?? process.env.REPOMCP_BASE_URL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const tools: RepomcpTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  const used = new Set<string>();
  for (const r of routes) {
    const method = r.method.toLowerCase();
    const pathParams = [...r.path.matchAll(/[{:]([A-Za-z_]\w*)\}?/g)].map((m) => m[1]);
    const normPath = r.path.replace(/:([A-Za-z_]\w*)/g, "{$1}");
    let name = operationToolName(method, normPath);
    for (let n = 2; used.has(name); n++) name = `${operationToolName(method, normPath)}_${n}`;
    used.add(name);
    const mutates = !["get", "head", "options"].includes(method);
    const op: OpenApiOperation = {
      tool: name,
      method,
      path: normPath,
      summary: `${r.method} ${normPath}`,
      params: pathParams.map((p) => ({ name: p, in: "path" as const, required: true })),
      bodySchema: mutates ? { type: "object" } : undefined,
      bodyRequired: false,
      needsAuth: false,
      tags: [],
    };
    const properties: Record<string, JsonSchemaProperty> = Object.fromEntries(pathParams.map((p) => [p, { type: "string" }]));
    properties.query = { type: "object", description: "Query string parameters", additionalProperties: true };
    if (mutates) properties.body = { type: "object", description: "JSON request body" };
    tools.push({
      name,
      description: `${r.method} ${normPath} (route found in ${r.file}; no spec, so parameters are guessed)`,
      inputSchema: { type: "object", properties, ...(pathParams.length ? { required: pathParams } : {}) },
      mutates,
      annotations: { readOnlyHint: !mutates, destructiveHint: method === "delete", openWorldHint: true },
    });
    handlers[name] = async (args) => {
      if (!baseUrl) return { error: "No base URL. Pass --base-url or set REPOMCP_BASE_URL.", request: { method: r.method, path: normPath } };
      const req = buildRequest(op, args, baseUrl);
      for (const [k, v] of Object.entries((args.query as Record<string, unknown>) ?? {})) req.query.set(k, String(v));
      Object.assign(req.init.headers, headersFromEnv());
      const qs = req.query.toString();
      const res = await fetchImpl(qs ? `${req.url}?${qs}` : req.url, { ...req.init, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* text */
      }
      return { status: res.status, ok: res.ok, body };
    };
  }
  return {
    kind: "routes",
    source: `${new Set(routes.map((r) => r.file)).size} source files`,
    label: "HTTP routes (static scan, no spec)",
    confidence: "low",
    executable: Boolean(baseUrl),
    baseUrl,
    tools,
    handlers,
    notes: [
      "No OpenAPI spec found, so routes come from scanning code: router prefixes may be missing and parameters are guessed.",
      ...(baseUrl ? [] : ["Calls need --base-url or REPOMCP_BASE_URL."]),
      "Extra headers (auth) from REPOMCP_HEADERS as a JSON object.",
    ],
  };
}
