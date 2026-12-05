import { bm25Search, buildBm25Index } from "./adapters/docs-bm25.js";
import type { Bm25Document } from "./adapters/docs-bm25.js";
import type { AdapterDiscovery, ToolHandler } from "./adapters/types.js";
import {
  META_TOOL_NAMES,
  applyVerdict,
  classifyAll,
  isHiddenWithoutWrite,
  selectDefaultTools,
  type CapabilityClass,
  type CurateContext,
  type CurationResult,
  type ToolVerdict,
} from "./curate.js";
import type { RepomcpTool } from "./types.js";

export type ToolsMode = "curated" | "all";

export type Catalog = {
  /** Every tool, reachable through call_tool. */
  all: RepomcpTool[];
  /** What tools/list shows. */
  listed: RepomcpTool[];
  handlers: Record<string, ToolHandler>;
  curation: CurationResult;
  mode: ToolsMode;
  allowWrite: boolean;
};

export type CatalogOptions = {
  allowWrite?: boolean;
  mode?: ToolsMode;
  limit?: number;
  context?: CurateContext;
  /** True when API tools will really send requests (--base-url). */
  hasBaseUrl?: boolean;
};

export function metaToolDefinitions(): RepomcpTool[] {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  return [
    {
      name: "search_tools",
      description:
        "Find tools by keyword. Only a small curated set is listed; use this to discover the rest (API routes, exported functions, scripts), then describe_tool and call_tool.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords, e.g. 'invoice list' or 'GET health'." },
          limit: { type: "number", description: "Max results (default 10, max 50)." },
          class: {
            type: "string",
            description: "Filter by capability class: read, search, navigate, mutate, exec, secret, internal.",
          },
          include_noise: { type: "boolean", description: "Also return tools classified as noise (helpers, auth plumbing, duplicates)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      mutates: false,
      annotations: readOnly,
    },
    {
      name: "describe_tool",
      description: "Full description, input schema, capability class and write-gating of one tool by exact name.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Exact tool name from search_tools." } },
        required: ["name"],
        additionalProperties: false,
      },
      mutates: false,
      annotations: readOnly,
    },
    {
      name: "call_tool",
      description:
        "Call any tool by name, listed or not. Mutating and exec tools still need --allow-write and respect --dry-run and the loop breaker.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact tool name." },
          arguments: { type: "object", description: "Arguments for that tool (see describe_tool).", additionalProperties: true },
        },
        required: ["name"],
        additionalProperties: false,
      },
      mutates: false,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
  ];
}

function bm25Text(t: RepomcpTool, v: ToolVerdict): string {
  return [t.name.replace(/_/g, " "), t.description, v.route ?? "", v.method ?? "", v.sourceFile ?? ""]
    .join(" ")
    .replace(/[_/.:{}-]+/g, " ");
}

export type SearchToolsResult = {
  query: string;
  results: {
    name: string;
    class: CapabilityClass;
    score: number;
    listed: boolean;
    description: string;
  }[];
  total: number;
  hiddenRequiresAllowWrite: number;
  noiseSkipped: number;
};

export function searchCatalog(
  catalog: Catalog,
  query: string,
  opts: { limit?: number; cls?: string; includeNoise?: boolean } = {},
): SearchToolsResult {
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)));
  const listedNames = new Set(catalog.listed.map((t) => t.name));
  const docs: Bm25Document[] = catalog.all.map((t) => ({
    id: t.name,
    path: "",
    kind: "doc",
    title: t.name,
    text: bm25Text(t, catalog.curation.byName.get(t.name) as ToolVerdict),
  }));
  const index = buildBm25Index(docs);
  const q = query.replace(/[_/.:{}-]+/g, " ");
  const hits = bm25Search(index, q, 400);
  let ranked: { name: string; rank: number }[];
  if (hits.length > 0) {
    const max = hits[0].score || 1;
    ranked = hits.map((h) => ({
      name: h.id,
      rank: (h.score / max) * 70 + (catalog.curation.byName.get(h.id)?.score ?? 0) * 0.3,
    }));
  } else {
    const needle = query.toLowerCase().trim();
    ranked = needle
      ? catalog.all
          .filter((t) => t.name.toLowerCase().includes(needle.replace(/\s+/g, "_")))
          .map((t) => ({ name: t.name, rank: catalog.curation.byName.get(t.name)?.score ?? 0 }))
      : [];
  }
  ranked.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name));

  let hidden = 0;
  let noise = 0;
  const results: SearchToolsResult["results"] = [];
  let total = 0;
  const byName = new Map(catalog.all.map((t) => [t.name, t]));
  for (const r of ranked) {
    const v = catalog.curation.byName.get(r.name);
    const t = byName.get(r.name);
    if (!v || !t) continue;
    if (opts.cls && v.class !== opts.cls) continue;
    if (isHiddenWithoutWrite(v, catalog.allowWrite)) {
      hidden++;
      continue;
    }
    if (v.noise && !opts.includeNoise) {
      noise++;
      continue;
    }
    total++;
    if (results.length < limit) {
      results.push({
        name: t.name,
        class: v.class,
        score: v.score,
        listed: listedNames.has(t.name),
        description: t.description.length > 180 ? `${t.description.slice(0, 177)}...` : t.description,
      });
    }
  }
  return { query, results, total, hiddenRequiresAllowWrite: hidden, noiseSkipped: noise };
}

export function describeCatalogTool(catalog: Catalog, name: string): unknown {
  const t = catalog.all.find((x) => x.name === name);
  const v = catalog.curation.byName.get(name);
  if (!t || !v) {
    throw new Error(`Unknown tool: ${name}. Use search_tools to find the exact name.`);
  }
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    class: v.class,
    kind: v.kind,
    usefulness: v.score,
    noise: v.noise,
    noiseReasons: v.reasons,
    requiresAllowWrite: v.requiresWrite,
    blockedNow: v.requiresWrite && !catalog.allowWrite,
    listed: catalog.listed.some((x) => x.name === name),
    call: { tool: "call_tool", arguments: { name: t.name, arguments: {} } },
  };
}

function planNote(v: ToolVerdict, hasBaseUrl?: boolean): string | undefined {
  if ((v.kind === "api" || v.kind === "graphql") && !hasBaseUrl) {
    return "Returns the request plan only; start repomcp with --base-url to send it.";
  }
  if (v.kind === "npm" || v.kind === "task" || v.kind === "cli") {
    return "Returns an execution plan only; use run_script to actually run it.";
  }
  if (v.kind === "code" || v.kind === "legacy") {
    return "Returns an invocation plan only; use read_file on the source to inspect it.";
  }
  return undefined;
}

/** Classify, normalise and curate a discovery into the full catalog and the small default list. */
export function buildCatalog(discovery: AdapterDiscovery, opts: CatalogOptions = {}): Catalog {
  const allowWrite = Boolean(opts.allowWrite);
  const mode: ToolsMode = opts.mode ?? "curated";
  const base = discovery.tools.filter((t) => !META_TOOL_NAMES.has(t.name));
  const withMeta = [...base, ...metaToolDefinitions()];
  const curation = classifyAll(withMeta, opts.context);
  const all = withMeta.map((t) => {
    const v = curation.byName.get(t.name) as ToolVerdict;
    return applyVerdict(t, v, planNote(v, opts.hasBaseUrl));
  });
  const listed =
    mode === "all" ? all : selectDefaultTools(all, curation, { allowWrite, limit: opts.limit });

  const catalog: Catalog = { all, listed, handlers: {}, curation, mode, allowWrite };
  const handlers: Record<string, ToolHandler> = { ...discovery.handlers };
  handlers.search_tools = (args) =>
    searchCatalog(catalog, String(args.query ?? ""), {
      limit: typeof args.limit === "number" ? args.limit : undefined,
      cls: typeof args.class === "string" ? args.class : undefined,
      includeNoise: args.include_noise === true,
    });
  handlers.describe_tool = (args) => describeCatalogTool(catalog, String(args.name ?? ""));
  const baseStatus = handlers.repo_status;
  if (baseStatus) {
    handlers.repo_status = async (args) => {
      const out = (await baseStatus(args)) as Record<string, unknown>;
      return { ...out, tools: { total: all.length, listed: catalog.listed.length, mode, allowWrite } };
    };
  }
  handlers.call_tool = () => {
    throw new Error("call_tool is dispatched by the MCP server; send tools/call with name=call_tool.");
  };
  catalog.handlers = handlers;
  return catalog;
}
