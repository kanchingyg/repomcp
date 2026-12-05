import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setGuards, startMcpServer, type McpOptions } from "../bridge.js";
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
};

export type HttpServeOptions = { host?: string; port?: number; token?: string; allowOrigins?: string[] };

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
export function instructionsFor(surface: Surface, ts: { all: RepomcpTool[]; listed: RepomcpTool[] }, opts: ServeOptions = {}, brief = ""): string {
  const writes = surface.tools.filter((t) => t.mutates).length;
  const what = surface.kind === "mcp" ? "tools of the repo's own MCP server" : surface.kind === "cli" ? "commands of the CLI" : surface.kind === "library" ? "library functions" : "HTTP operations of the API";
  const lines = [
    ...(brief ? [brief] : []),
    `Tools for ${surface.label}: the ${what} found in the repo (${surface.kind}, from ${surface.source}). ${ts.all.length - (ts.all.length > ts.listed.length ? 3 : 0)} tools; names follow the repo's own operation names.`,
  ];
  if (ts.all.length > ts.listed.length) lines.push("Many tools: use search_tools to find one, describe_tool for its arguments, call_tool to run it.");
  if (writes && !opts.allowWrite) lines.push(`${writes} state-changing tools are hidden. The user can restart the server with --allow-write to expose them.`);
  if (opts.dryRun) lines.push("Dry run: state-changing calls are not executed.");
  if (surface.auth?.length)
    lines.push(
      baseIsTrusted(opts)
        ? "Auth comes from the server's environment (REPOMCP_AUTH); a 401/403 means it is missing or wrong."
        : "Credentials are not sent: the API host comes from the repo's own spec. The user can pass --base-url (or --trust-spec-servers) to send REPOMCP_AUTH.",
    );
  lines.push(`Replies over ${MAX_REPLY_CHARS} characters are truncated; narrow with the tool's filter/limit arguments.`);
  return lines.join(" ");
}

/** Detect and build everything a transport needs. No I/O on stdin/stdout. */
export async function prepare(root: string, opts: ServeOptions): Promise<{ verdict: Verdict; toolset?: ReturnType<typeof buildToolset>; instructions?: string }> {
  setGuards({ allowWrite: Boolean(opts.allowWrite), dryRun: Boolean(opts.dryRun) });
  const { verdict } = await detectGuarded(root, opts);
  if (!verdict.primary || verdict.primary.tools.length === 0) return { verdict };
  const toolset = buildToolset(verdict.primary, opts);
  return { verdict, toolset, instructions: instructionsFor(verdict.primary, toolset, opts, readmeBrief(root)) };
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
  return { tools: toolset.all, listedTools: toolset.listed, handlers: toolset.handlers, serverName: opts.name ? `repomcp-${opts.name}` : "repomcp", instructions, maxChars: MAX_REPLY_CHARS };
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
    fit: v.fit,
    reason: v.reason,
    primary: v.primary ? surf(v.primary) : null,
    skipped: v.skipped,
    hints: v.hints,
    tools: primaryTools.map((t) => ({ name: t.name, mutates: Boolean(t.mutates), description: t.description })),
  };
}
