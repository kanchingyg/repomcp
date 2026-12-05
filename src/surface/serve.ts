import { setGuards, startMcpServer } from "../bridge.js";
import type { RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import { detectRepo, type DetectOptions } from "./detect.js";
import type { Surface, Verdict } from "./types.js";

/** Above this many tools, list a few plus search/describe/call meta-tools. */
export const LIST_LIMIT = 60;

export type ServeOptions = DetectOptions & { allowWrite?: boolean; dryRun?: boolean; include?: string[]; exclude?: string[] };

function globToRe(g: string): RegExp {
  return new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
}

export function filterTools(tools: RepomcpTool[], include?: string[], exclude?: string[]): RepomcpTool[] {
  const inc = include?.map(globToRe);
  const exc = exclude?.map(globToRe);
  return tools.filter((t) => (!inc?.length || inc.some((r) => r.test(t.name))) && !exc?.some((r) => r.test(t.name)));
}

/** Tools for one surface, with optional meta-tools when the surface is large. */
export function buildToolset(surface: Surface, opts: ServeOptions = {}): { all: RepomcpTool[]; listed: RepomcpTool[]; handlers: Record<string, ToolHandler> } {
  const visible = filterTools(surface.tools, opts.include, opts.exclude).filter((t) => opts.allowWrite || !t.mutates);
  const handlers: Record<string, ToolHandler> = {};
  for (const t of visible) if (surface.handlers[t.name]) handlers[t.name] = surface.handlers[t.name];
  if (visible.length <= LIST_LIMIT) return { all: visible, listed: visible, handlers };

  const search: RepomcpTool = {
    name: "search_tools",
    description: `Search the ${visible.length} tools of ${surface.label} by keyword. Then call one with call_tool.`,
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  };
  const describe: RepomcpTool = {
    name: "describe_tool",
    description: "Full description and input schema of one tool.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  };
  const call: RepomcpTool = {
    name: "call_tool",
    description: "Call any tool by name with its arguments.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name"], additionalProperties: false },
  };
  handlers.search_tools = (args) => {
    const words = String(args.query ?? "").toLowerCase().split(/\W+/).filter(Boolean);
    const scored = visible
      .map((t) => {
        const hay = `${t.name} ${t.description}`.toLowerCase();
        return { t, score: words.reduce((n, w) => n + (t.name.includes(w) ? 3 : 0) + (hay.includes(w) ? 1 : 0), 0) };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Number(args.limit ?? 15));
    return scored.map(({ t }) => ({ name: t.name, description: t.description }));
  };
  handlers.describe_tool = (args) => visible.find((t) => t.name === args.name) ?? { error: `No tool named ${String(args.name)}` };
  const listed = [search, describe, call, ...visible.slice(0, LIST_LIMIT - 3)];
  return { all: [...visible, search, describe, call], listed, handlers };
}

export async function serve(root: string, opts: ServeOptions): Promise<Verdict> {
  setGuards({ allowWrite: Boolean(opts.allowWrite), dryRun: Boolean(opts.dryRun) });
  const verdict = await detectRepo(root, opts);
  if (!verdict.primary || verdict.primary.tools.length === 0) return verdict;
  const ts = buildToolset(verdict.primary, opts);
  startMcpServer({ repoRoot: root, tools: ts.all, listedTools: ts.listed, handlers: ts.handlers });
  return verdict;
}

/** JSON-safe report of a verdict for agents (no handlers). */
export function verdictReport(v: Verdict, opts: ServeOptions = {}): Record<string, unknown> {
  const surf = (s: Surface) => ({
    kind: s.kind,
    label: s.label,
    source: s.source,
    confidence: s.confidence,
    executable: s.executable,
    baseUrl: s.baseUrl,
    auth: s.auth,
    toolCount: s.tools.length,
    notes: s.notes,
  });
  const primaryTools = v.primary ? filterTools(v.primary.tools, opts.include, opts.exclude) : [];
  return {
    root: v.root,
    kind: v.kind,
    fit: v.fit,
    reason: v.reason,
    primary: v.primary ? surf(v.primary) : null,
    skipped: v.skipped,
    hints: v.hints,
    tools: primaryTools.map((t) => ({ name: t.name, mutates: Boolean(t.mutates), description: t.description })),
  };
}
