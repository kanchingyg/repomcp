import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setGuards, slimAnnotations, startMcpServer, type McpOptions } from "../bridge.js";
import { createGuard } from "../guard.js";
import { snippet, planRemote, TOKEN_ENV } from "../agent/add.js";
import type { RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";
import { detectRepo, type DetectOptions } from "./detect.js";
import type { Surface, Verdict } from "./types.js";

/** Tool output cap for MCP replies, in characters. */
export const MAX_REPLY_CHARS = 60_000;

/** Above this many tools, list a few plus search/describe/call meta-tools. */
export const LIST_LIMIT = 60;

export type ServeOptions = DetectOptions & {
  allowWrite?: boolean;
  dryRun?: boolean;
  include?: string[];
  exclude?: string[];
  name?: string;
  /** Let API calls reach private, loopback and metadata addresses. */
  allowPrivate?: boolean;
  /** Send REPOMCP_AUTH / REPOMCP_HEADERS to the host the spec's own `servers` names. Default: only to a --base-url you gave. */
  trustSpecServers?: boolean;
  /** Context budget in tokens for tools/list + instructions. Unset = list everything the default way. */
  budget?: number;
  /** README purpose line; dropped first when a budget is tight. */
  brief?: string;
};

/** Listing detail, richest first: everything; same tools with short text; the best few plus meta-tools; meta-tools only. */
export type Tier = "full" | "terse" | "top" | "meta";

/** Conservative size of JSON text in tokens (schema-heavy JSON runs near 3.5 characters per token). */
export const estTokens = (text: string) => Math.ceil(text.length / 3.5);

/** Reply cap in characters: the default, or at most half the budget so one reply cannot eat the context. */
export const replyCharsFor = (budget?: number) => (budget ? Math.max(2000, Math.min(MAX_REPLY_CHARS, Math.floor(budget * 2))) : MAX_REPLY_CHARS);

/** The budget from --budget or REPOMCP_BUDGET: a positive whole number of tokens, at least 500. */
export function parseBudget(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 500) throw new Error(`--budget must be a whole number of tokens, 500 or more (got ${raw}).`);
  return n;
}

export type HttpServeOptions = { host?: string; port?: number; token?: string; allowOrigins?: string[] };

function globToRe(g: string): RegExp {
  return new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
}

export function filterTools(tools: RepomcpTool[], include?: string[], exclude?: string[]): RepomcpTool[] {
  const inc = include?.map(globToRe);
  const exc = exclude?.map(globToRe);
  return tools.filter((t) => (!inc?.length || inc.some((r) => r.test(t.name))) && !exc?.some((r) => r.test(t.name)));
}

function metaTools(visible: RepomcpTool[], label: string): { tools: RepomcpTool[]; handlers: Record<string, ToolHandler> } {
  const search: RepomcpTool = {
    name: "search_tools",
    description: `Search the ${visible.length} tools of ${label} by keyword. Then call one with call_tool.`,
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
  const handlers: Record<string, ToolHandler> = {
    search_tools: (args) => {
      const words = String(args.query ?? "").toLowerCase().split(/\W+/).filter(Boolean);
      return visible
        .map((t) => {
          const hay = `${t.name} ${t.description}`.toLowerCase();
          return { t, score: words.reduce((n, w) => n + (t.name.includes(w) ? 3 : 0) + (hay.includes(w) ? 1 : 0), 0) };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, Number(args.limit ?? 15))
        .map(({ t }) => ({ name: t.name, description: t.description }));
    },
    describe_tool: (args) => visible.find((t) => t.name === args.name) ?? { error: `No tool named ${String(args.name)}` },
  };
  return { tools: [search, describe, call], handlers };
}

/** Same tool, a fraction of the tokens: one short sentence, types only (enums kept when small), no property prose. describe_tool returns the full form. */
export function terseTool(t: RepomcpTool): RepomcpTool {
  const props = Object.fromEntries(
    Object.entries(t.inputSchema.properties ?? {}).map(([k, v]) => {
      const p: Record<string, unknown> = { type: v.type ?? "string" };
      if (Array.isArray(v.enum) && v.enum.length <= 6) p.enum = v.enum;
      if (v.type === "array" && v.items && typeof v.items === "object") p.items = { type: (v.items as { type?: string }).type ?? "string" };
      return [k, p];
    }),
  );
  const desc = t.description.length > 90 ? `${t.description.slice(0, 87).trimEnd()}...` : t.description;
  const schema: RepomcpTool["inputSchema"] = { type: "object", properties: props as RepomcpTool["inputSchema"]["properties"] };
  if (t.inputSchema.required?.length) schema.required = t.inputSchema.required;
  return { ...t, description: desc, inputSchema: schema, annotations: t.mutates ? t.annotations : undefined };
}

/** Which tools to keep when only a few fit: few required arguments, short paths, small schemas first. */
function importance(t: RepomcpTool): number {
  const depth = (/ (\/[^\s,)]*)/.exec(t.description)?.[1].split("/").length ?? 2) - 1;
  return (t.inputSchema.required?.length ?? 0) * 2 + Object.keys(t.inputSchema.properties ?? {}).length * 0.5 + depth + t.name.length * 0.05;
}

const listCost = (tools: RepomcpTool[], instructions: string) =>
  estTokens(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: slimAnnotations(t.annotations) }))) + instructions);

export type Toolset = { all: RepomcpTool[]; listed: RepomcpTool[]; handlers: Record<string, ToolHandler>; tier: Tier; count: number; meta: boolean; instructions?: string };

/** Tools for one surface. Over LIST_LIMIT tools, or over the context budget, list a few plus search/describe/call meta-tools. */
export function buildToolset(surface: Surface, opts: ServeOptions = {}): Toolset {
  const visible = filterTools(surface.tools, opts.include, opts.exclude).filter((t) => opts.allowWrite || !t.mutates);
  const handlers: Record<string, ToolHandler> = {};
  for (const t of visible) {
    const h = surface.handlers[t.name];
    if (!h) continue;
    const required = t.inputSchema.required ?? [];
    handlers[t.name] = (args) => {
      const missing = required.filter((k) => args[k] === undefined);
      if (missing.length) throw new Error(`${t.name}: missing required argument(s): ${missing.join(", ")}. See the tool's inputSchema.`);
      return h(args);
    };
  }
  const meta = metaTools(visible, surface.label);
  Object.assign(handlers, visible.length > LIST_LIMIT || opts.budget ? meta.handlers : {});
  const make = (tier: Tier, listed: RepomcpTool[], withMeta: boolean): Toolset => ({
    all: withMeta ? [...visible, ...meta.tools] : visible,
    listed,
    handlers,
    tier,
    count: visible.length,
    meta: withMeta,
  });
  const base = visible.length <= LIST_LIMIT ? make("full", visible, false) : make("full", [...meta.tools, ...visible.slice(0, LIST_LIMIT - 3)], true);
  if (!opts.budget) return base;

  const budget = opts.budget;
  const trySet = (ts: Toolset): Toolset | undefined => {
    const instructions = instructionsFor(surface, ts, opts, ts.tier === "full" || ts.tier === "terse" ? opts.brief : "");
    return listCost(ts.listed, instructions) <= budget ? { ...ts, instructions } : undefined;
  };
  const ranked = [...visible].sort((a, b) => importance(a) - importance(b));
  const candidates: (() => Toolset)[] = [
    () => base,
    () => make("terse", [...meta.tools, ...visible.map(terseTool)], true),
    ...[40, 20, 10, 5, 3, 1].filter((n) => n < visible.length).map((n) => () => make("top", [...meta.tools, ...ranked.slice(0, n).map(terseTool)], true)),
    () => make("meta", meta.tools, true),
  ];
  for (const c of candidates) {
    const ok = trySet(c());
    if (ok) return ok;
  }
  const last = make("meta", meta.tools, true);
  return { ...last, instructions: instructionsFor(surface, last, opts, "") };
}

/** What the repo is for, in its own words: the first prose paragraph of the README, plus the env vars it names. */
export function readmeBrief(root: string): string {
  let text: string;
  try {
    text = readFileSync(join(root, "README.md"), "utf8");
  } catch {
    return "";
  }
  const para = text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_]/g, "").replace(/\s+/g, " ").trim())
    .find((p) => p.length > 40 && !/^(#|\||<|-|\[|\$|\+|\u2502|\u250c)/.test(p) && !/^[^a-z]*$/.test(p));
  const env = [...new Set(text.match(/\b[A-Z][A-Z0-9]+_(?:URL|TOKEN|KEY|SECRET|DSN|PROFILE|REGION)\b/g) ?? [])].slice(0, 6);
  return [para ? `Purpose: ${para.length > 300 ? `${para.slice(0, 297)}...` : para}` : "", env.length ? `Needs in the environment: ${env.join(", ")}.` : ""].filter(Boolean).join(" ");
}

/** What the agent should know about this server before its first call. */
export function instructionsFor(surface: Surface, ts: Pick<Toolset, "tier" | "count" | "meta">, opts: ServeOptions = {}, brief = ""): string {
  const writes = surface.tools.filter((t) => t.mutates).length;
  const what = surface.kind === "mcp" ? "tools of the repo's own MCP server" : surface.kind === "cli" ? "commands of the CLI" : surface.kind === "library" ? "library functions" : "HTTP operations of the API";
  const lines = [
    ...(brief ? [brief] : []),
    `Tools for ${surface.label}: the ${what} found in the repo (${surface.kind}, from ${surface.source}). ${ts.count} tools; names follow the repo's own operation names.`,
  ];
  const tierNote: Record<Tier, string> = {
    full: "",
    terse: "Short listing to fit a small context: descriptions and argument schemas are trimmed. describe_tool gives a tool's full schema.",
    top: "Small context: only the most basic tools are listed. Use search_tools for the rest, describe_tool for full arguments, call_tool to run any tool by name.",
    meta: "Small context: no tools are listed. Use search_tools to find one, describe_tool for its arguments, call_tool to run it.",
  };
  if (ts.tier !== "full") lines.push(tierNote[ts.tier]);
  else if (ts.meta) lines.push("Many tools: use search_tools to find one, describe_tool for its arguments, call_tool to run it.");
  if (writes && !opts.allowWrite) lines.push(`${writes} state-changing tools are hidden. The user can restart the server with --allow-write to expose them.`);
  if (opts.dryRun) lines.push("Dry run: state-changing calls are not executed.");
  if (surface.auth?.length)
    lines.push(
      baseIsTrusted(opts)
        ? "Auth comes from the server's environment (REPOMCP_AUTH); a 401/403 means it is missing or wrong."
        : "Credentials are not sent: the API host comes from the repo's own spec. The user can pass --base-url (or --trust-spec-servers) to send REPOMCP_AUTH.",
    );
  lines.push(`Replies over ${replyCharsFor(opts.budget)} characters are truncated; narrow with the tool's filter/limit arguments.`);
  return lines.join(" ");
}

/** Detect and build everything a transport needs. No I/O on stdin/stdout. */
export async function prepare(root: string, opts: ServeOptions): Promise<{ verdict: Verdict; toolset?: ReturnType<typeof buildToolset>; instructions?: string }> {
  setGuards({ allowWrite: Boolean(opts.allowWrite), dryRun: Boolean(opts.dryRun) });
  const { verdict } = await detectGuarded(root, opts);
  if (!verdict.primary || verdict.primary.tools.length === 0) return { verdict };
  const o = { ...opts, brief: readmeBrief(root) };
  const toolset = buildToolset(verdict.primary, o);
  return { verdict, toolset, instructions: toolset.instructions ?? instructionsFor(verdict.primary, toolset, o, o.brief) };
}

/** True when the operator named the API origin (flag or env), so credentials may go there. */
export const baseIsTrusted = (opts: ServeOptions) => Boolean(opts.baseUrl || process.env.REPOMCP_BASE_URL || opts.trustSpecServers);

/** detectRepo with every API call routed through the SSRF/credential guard, pinned to the resolved base URL. */
export async function detectGuarded(root: string, opts: ServeOptions): Promise<{ verdict: Verdict }> {
  const g = createGuard({ allowPrivate: opts.allowPrivate, fetchImpl: opts.fetchImpl });
  const verdict = await detectRepo(root, { ...opts, fetchImpl: g.fetch });
  g.pin(verdict.primary?.baseUrl, baseIsTrusted(opts));
  return { verdict };
}

/** stdio transport over a prepared toolset. */
export async function serve(root: string, opts: ServeOptions): Promise<Verdict> {
  const { verdict, toolset, instructions } = await prepare(root, opts);
  if (!toolset || !verdict.primary) return verdict;
  process.stderr.write(`repomcp: serving ${toolset.listed.length} of ${toolset.all.length} tools from ${verdict.primary.label}${opts.allowWrite ? "" : " (read-only)"}\n`);
  startMcpServer(mcpOptions(toolset, opts, instructions));
  return verdict;
}

function mcpOptions(toolset: NonNullable<Awaited<ReturnType<typeof prepare>>["toolset"]>, opts: ServeOptions, instructions?: string): McpOptions {
  return { tools: toolset.all, listedTools: toolset.listed, handlers: toolset.handlers, serverName: opts.name ? `repomcp-${opts.name}` : "repomcp", instructions, maxChars: replyCharsFor(opts.budget) };
}

/** Streamable HTTP transport at /mcp. A non-loopback host needs a token; one is generated and shown once if none is given. */
export async function serveHttp(root: string, opts: ServeOptions, http: HttpServeOptions): Promise<Verdict> {
  const { verdict, toolset, instructions } = await prepare(root, opts);
  if (!toolset || !verdict.primary) return verdict;
  const { isLoopbackHost, newToken, startHttp } = await import("../http.js");
  const host = http.host ?? "127.0.0.1";
  const generated = !http.token && !isLoopbackHost(host);
  const token = http.token ?? (generated ? newToken() : undefined);
  const { port } = await startHttp({ mcp: mcpOptions(toolset, opts, instructions), host, port: http.port, token, allowOrigins: http.allowOrigins });
  const shown = isLoopbackHost(host) || host === "0.0.0.0" || host === "::" ? "localhost" : host;
  const url = `http://${shown}:${port}/mcp`;
  const err = (t: string) => process.stderr.write(`${t}\n`);
  err(`repomcp: serving ${toolset.listed.length} of ${toolset.all.length} tools from ${verdict.primary.label}${opts.allowWrite ? "" : " (read-only)"}`);
  err(`repomcp: listening on ${url}`);
  if (generated) err(`repomcp: generated token (shown once): ${token}\nrepomcp: clients send it as "Authorization: Bearer <token>"; the snippets below read it from ${TOKEN_ENV}, so export ${TOKEN_ENV}=<token> first.`);
  else if (token) err(`repomcp: bearer token required (Authorization: Bearer ...). The snippets below read it from ${TOKEN_ENV}.`);
  if (!isLoopbackHost(host)) err("repomcp: plain HTTP. Put TLS in front (reverse proxy or Cloudflare Tunnel) before exposing it beyond a trusted network.");
  const plan = planRemote(url, opts.name ? `repomcp-${opts.name}` : undefined, Boolean(token));
  err(`\nClaude Code:\n  ${snippet("claude", plan)}`);
  err(`Other clients: repomcp add --url ${url} --for cursor|vscode|codex|cline|kilocode|roo|opencode|qwen|gemini|windsurf|zed|dsh`);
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
    fit: v.ambiguous ? "ambiguous" : v.fit,
    reason: v.reason,
    candidates: v.candidates?.map((c) => ({ kind: c.kind, source: c.source, score: c.score, signals: c.signals, choose: c.choose })),
    primary: v.primary ? surf(v.primary) : null,
    skipped: v.skipped,
    hints: v.hints,
    tools: primaryTools.map((t) => ({ name: t.name, mutates: Boolean(t.mutates), description: t.description })),
  };
}
