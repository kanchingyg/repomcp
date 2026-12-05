import { parseInspectBudget } from "../budget.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { guardMutatingTool, redactSecrets, setGuards } from "../bridge.js";
import { findSpecFiles } from "../surface/openapi.js";
import { buildToolset, detectGuarded, parseBudget, serve, serveHttp, verdictReport, type ServeOptions } from "../surface/serve.js";
import type { SurfaceKind, Verdict } from "../surface/types.js";
import { HARNESSES, nameFromTarget, planAdd, planRemote, snippet, writeConfig, type Harness } from "./add.js";
import { flagBool, flagList, flagStr, parseArgs, type ParsedArgs } from "./args.js";
import { classifyError, EXIT, emitError, JourneyError, suggestNames } from "./errors.js";
import { describeTool, summarize, toolLine } from "./format.js";
import { resolveTarget, type ResolvedTarget } from "./targets.js";

export const AGENT_COMMANDS = new Set(["inspect", "tools", "describe", "call", "serve", "add"]);

export const USAGE = `repomcp: turn any repo's API, spec or CLI into tools for an agent.

  repomcp inspect <target>                     is it a fit? which tools? (exit 2 = not a fit)
  repomcp tools <target>                       one line per tool: r|w name(args)  summary
  repomcp describe <target> <tool>             arguments of one tool
  repomcp call <target> <tool> ['{"a":1}']     run a tool, print the result
  repomcp add <target> [--for claude|cursor|vscode|codex|cline|kilocode|roo|opencode|qwen|gemini|windsurf|zed|dsh|json|all] [--write]
                                               print (or write) the MCP config
  repomcp add --url <https://host/mcp> [--for ...]   same, for a repomcp served over HTTP
  repomcp serve <target>                       stdio MCP server (same as: <target> --mcp)
  repomcp serve <target> --http [--port 8787] [--host 127.0.0.1] [--token T]
                                               Streamable HTTP at /mcp; a non-loopback host needs a token
                                               (--token or REPOMCP_TOKEN, else one is generated and printed once)

<target>   path | github:owner/repo | owner/repo | https URL of an OpenAPI spec
Output     terse text by default; --json = full JSON; --raw = untouched upstream body (call)
Choose     --surface openapi|cli|routes  --spec <file>  --path <subdir>  --base-url <url>
Inspect    --inspect-budget <ms> (or REPOMCP_INSPECT_BUDGET_MS): stop probing after this long, default 10000, 0 = no limit
Context    --budget <tokens> (or REPOMCP_BUDGET): shrink tools/list + instructions to fit, e.g. --budget 8000
Safety     writes are off unless --allow-write; --dry-run; --refresh re-fetches a remote target
           --install runs the repo's own build code (uv/npm/cargo/go): only on repos you trust
           API calls stay on the API's own host and never reach private/metadata addresses unless --allow-private;
           REPOMCP_AUTH is sent only to a --base-url you gave (or with --trust-spec-servers)
Env        REPOMCP_AUTH, REPOMCP_AUTH_<SCHEME>, REPOMCP_HEADERS='{"X-Key":"v"}', REPOMCP_BASE_URL, GITHUB_TOKEN
Exit       0 ok | 1 error | 2 nothing to serve, not a fit, or no such tool | 3 write blocked
`;

const NON_PASSTHROUGH = new Set(["--json", "--raw", "--for", "--name", "--write", "--force", "--max-chars", "--refresh", "--mcp", "--http", "--port", "--host", "--token", "--url", "--allow-origin"]);

function passthrough(p: ParsedArgs): string[] {
  const out: string[] = [];
  for (const [k, v] of p.flags) if (!NON_PASSTHROUGH.has(k)) out.push(...(v === true ? [k] : [k, v]));
  return out;
}

function serveOptions(p: ParsedArgs): ServeOptions {
  return {
    baseUrl: flagStr(p, "--base-url"),
    surface: flagStr(p, "--surface") as SurfaceKind | undefined,
    install: flagBool(p, "--install"),
    allowWrite: flagBool(p, "--allow-write"),
    dryRun: flagBool(p, "--dry-run"),
    allowPrivate: flagBool(p, "--allow-private"),
    trustSpecServers: flagBool(p, "--trust-spec-servers"),
    budget: parseBudget(flagStr(p, "--budget") ?? process.env.REPOMCP_BUDGET),
    inspectBudgetMs: parseInspectBudget(flagStr(p, "--inspect-budget")),
    include: flagList(p, "--include"),
    exclude: flagList(p, "--exclude"),
  };
}

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s}'`);

async function load(p: ParsedArgs, targetArg: string | undefined): Promise<{ target: ResolvedTarget; v: Verdict; opts: ServeOptions }> {
  const surface = flagStr(p, "--surface");
  if (surface && !["mcp", "openapi", "cli", "routes", "library"].includes(surface)) throw new JourneyError(`--surface must be mcp, openapi, cli or routes (got ${surface}).`, "bad_args");
  const target = await resolveTarget(targetArg, { refresh: flagBool(p, "--refresh"), path: flagStr(p, "--path"), spec: flagStr(p, "--spec") });
  const opts = { ...serveOptions(p), specUrl: target.specUrl };
  let { verdict: v } = await detectGuarded(target.root, opts);
  if (target.empty) v = { ...v, reason: "The repository is empty." };
  return { target, v, opts };
}

function whatWouldFit(v: Verdict): string[] {
  if (v.fit) return [];
  const base = ["an OpenAPI spec (openapi.json / openapi.yaml)", "a declared CLI (bin in package.json, [project.scripts] in pyproject.toml)"];
  if (v.kind === "app") return [...base, "or point repomcp at the backend repo / spec URL instead of the UI"];
  if (v.kind === "library") return [...base, "or a thin CLI or HTTP wrapper around the library"];
  return base;
}

/** Full machine report. Shape is versioned by `schema`. */
export function inspectReport(target: ResolvedTarget, v: Verdict, opts: ServeOptions): Record<string, unknown> {
  const base = verdictReport(v, opts) as { tools: { name: string; mutates: boolean }[] };
  const specs = target.root.endsWith("/") || /\.(json|ya?ml)$/i.test(target.root) ? [] : findSpecFiles(target.root).map((f) => relative(target.root, f)).slice(0, 10);
  const t = quote(target.canonical);
  const firstRead = base.tools.find((x) => !x.mutates)?.name;
  const servable = v.fit && base.tools.length > 0;
  return {
    schema: 1,
    ...base,
    target: target.canonical,
    servable,
    writeTools: base.tools.filter((x) => x.mutates).length,
    specFiles: specs,
    whatWouldFit: v.ambiguous ? [] : whatWouldFit(v),
    choose: v.ambiguous ? v.shortlist?.map((c) => ({ kind: c.kind, source: c.source, score: c.score, flags: c.choose, command: `repomcp inspect ${t} ${c.choose}` })) : undefined,
    next: servable ? { tools: `repomcp tools ${t}`, call: firstRead ? `repomcp call ${t} ${firstRead} '{}'` : undefined, add: `repomcp add ${t}` } : undefined,
    exit: servable ? EXIT.ok : EXIT.notFit,
  };
}

function inspectText(r: Record<string, any>): string {
  const p = r.primary as Record<string, any> | null;
  const lines = [`fit: ${r.fit === "ambiguous" ? "ambiguous" : r.fit ? "yes" : "no"}  kind: ${r.kind}  ${r.reason}`];
  for (const c of r.choose ?? []) lines.push(`choose: ${c.command}  (${c.kind} ${c.source}, score ${c.score})`);
  if (p) {
    lines.push(`serving: ${p.label} (${p.kind}, ${p.source}), ${r.tools.length} tools, ${r.writeTools} write${p.executable ? "" : ", not runnable yet"}${p.baseUrl ? `, base ${p.baseUrl}` : ""}`);
    if (p.auth?.length) lines.push(`auth: ${p.auth.join(", ")} (set REPOMCP_AUTH)`);
  }
  for (const s of r.skipped) lines.push(`skipped: ${s.kind} ${s.source}`);
  if (r.specFiles.length > 1) lines.push(`specs: ${r.specFiles.join(", ")} (choose one with --spec)`);
  for (const h of r.hints) lines.push(`hint: ${h}`);
  if (r.whatWouldFit.length) lines.push(`would fit: ${r.whatWouldFit.join("; ")}`);
  if (r.next) lines.push(`next: ${r.next.tools} | ${r.next.add}`);
  return lines.join("\n");
}

const compact = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** Print big output in full unless it is huge, then spill to a file. */
function emitBulk(text: string, p: ParsedArgs): void {
  const max = Number(flagStr(p, "--max-chars") ?? 200_000);
  if (max > 0 && text.length > max) {
    const file = join(mkdtempSync(join(tmpdir(), "repomcp-out-")), "out.json");
    writeFileSync(file, text);
    process.stdout.write(`${JSON.stringify({ truncated: true, chars: text.length, file, hint: "read the file, or raise --max-chars (0 = no limit)" })}\n`);
    return;
  }
  process.stdout.write(`${text}\n`);
}

export async function runAgentCommand(argv: string[]): Promise<void> {
  const p = parseArgs(argv);
  const [cmd, targetArg, ...rest] = p.positionals;
  const json = flagBool(p, "--json");
  try {
    await dispatch(cmd, targetArg, rest, p);
  } catch (e) {
    emitError(classifyError(e, targetArg), json);
  }
}

async function dispatch(cmd: string, targetArg: string | undefined, rest: string[], p: ParsedArgs): Promise<void> {
  if (cmd === "serve") {
    const target = await resolveTarget(targetArg, { refresh: flagBool(p, "--refresh"), path: flagStr(p, "--path"), spec: flagStr(p, "--spec") });
    const opts = { ...serveOptions(p), specUrl: target.specUrl };
    const named = { ...opts, name: nameFromTarget(target.canonical) };
    const port = flagStr(p, "--port");
    if (port !== undefined && !(Number(port) >= 0 && Number(port) < 65536 && Number.isInteger(Number(port)))) throw new JourneyError(`--port must be 0-65535 (got ${port}).`, "bad_args");
    const v = flagBool(p, "--http")
      ? await serveHttp(target.root, named, { host: flagStr(p, "--host"), port: port === undefined ? undefined : Number(port), token: flagStr(p, "--token") ?? process.env.REPOMCP_TOKEN, allowOrigins: flagList(p, "--allow-origin") })
      : await serve(target.root, named);
    if (!v.primary || v.primary.tools.length === 0) throw new JourneyError(`Nothing to serve. ${v.reason}`, "not_fit", EXIT.notFit, [...v.hints, ...whatWouldFit(v)].join(" "));
    return;
  }
  const json = flagBool(p, "--json");
  if (cmd === "add" && flagStr(p, "--url")) return addConfig(p, planRemote(flagStr(p, "--url")!, flagStr(p, "--name"), flagBool(p, "--auth") ? true : undefined), json);
  const { target, v, opts } = await load(p, targetArg);
  const report = inspectReport(target, v, opts);
  const servable = report.servable === true;

  if (cmd === "inspect") {
    process.stdout.write(`${json ? JSON.stringify(report) : inspectText(report)}\n`);
    process.exitCode = servable ? EXIT.ok : EXIT.notFit;
    return;
  }
  if (!servable || !v.primary) throw new JourneyError(`Nothing to ${cmd}. ${v.reason}`, "not_fit", EXIT.notFit, [...v.hints, ...whatWouldFit(v)].join(" "));
  const ts = buildToolset(v.primary, { ...opts, allowWrite: true });
  const real = ts.all.filter((t) => !["search_tools", "describe_tool", "call_tool"].includes(t.name));
  const find = (name: string | undefined) => {
    const t = real.find((x) => x.name === name);
    if (!t) {
      const near = suggestNames(name ?? "", real.map((x) => x.name));
      throw new JourneyError(`No tool "${name ?? ""}".${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`, "no_tool", EXIT.notFit, `List them: repomcp tools ${quote(target.canonical)}`);
    }
    return t;
  };

  if (cmd === "tools") {
    if (json) process.stdout.write(`${JSON.stringify(real.map((t) => ({ name: t.name, mutates: Boolean(t.mutates), description: t.description, inputSchema: t.inputSchema })))}\n`);
    else process.stdout.write(`${real.map(toolLine).join("\n")}\n`);
    return;
  }
  if (cmd === "describe") {
    const t = find(rest[0]);
    process.stdout.write(`${json ? JSON.stringify(t) : describeTool(t)}\n`);
    return;
  }
  if (cmd === "add") {
    return addConfig(p, planAdd(target.canonical, passthrough(p), Boolean(v.primary.auth?.length), flagStr(p, "--name")), json);
  }
  // call
  const tool = find(rest[0]);
  let args: Record<string, unknown> = {};
  if (rest[1]) {
    try {
      const parsed: unknown = JSON.parse(rest[1]);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      args = parsed as Record<string, unknown>;
    } catch {
      throw new JourneyError(`Arguments must be one JSON object, e.g. '{"limit":5}'. Got: ${rest[1].slice(0, 80)}`, "bad_args", EXIT.error, `Arguments: repomcp describe ${quote(target.canonical)} ${tool.name}`);
    }
  }
  if (tool.mutates && !opts.allowWrite) throw new JourneyError(`"${tool.name}" changes state; pass --allow-write to run it.`, "write_blocked", EXIT.writeBlocked);
  setGuards({ allowWrite: Boolean(opts.allowWrite), dryRun: Boolean(opts.dryRun) });
  const blocked = guardMutatingTool(tool);
  if (blocked.blocked) {
    process.stdout.write(`${blocked.reason}\n`);
    return;
  }
  const result: unknown = await ts.handlers[tool.name](args);
  const env = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
  const isEnvelope = "status" in env && "body" in env;
  const failed = env.ok === false || "error" in env;
  if (flagBool(p, "--raw")) emitBulk(redactSecrets(compact(isEnvelope ? env.body : result)), p);
  else if (json) emitBulk(redactSecrets(JSON.stringify(result)), p);
  else {
    const shown = isEnvelope && env.ok !== false ? env.body : result;
    const s = summarize(shown);
    process.stdout.write(`${redactSecrets(compact(s.value))}\n`);
    if (s.cut) process.stderr.write("repomcp: output summarized; --raw for the full body, --json for the envelope\n");
  }
  if (failed) {
    if (typeof env.hint === "string") process.stderr.write(`hint: ${env.hint}\n`);
    process.exitCode = EXIT.error;
  }
}

function addConfig(p: ParsedArgs, plan: ReturnType<typeof planAdd>, json: boolean): void {
  const forWhat = flagStr(p, "--for") ?? "claude";
  const targets = forWhat === "all" ? HARNESSES : [forWhat as Harness];
  if (targets.some((h) => !HARNESSES.includes(h))) throw new JourneyError(`--for must be one of ${HARNESSES.join(", ")}, all.`, "bad_args");
  if (flagBool(p, "--write")) {
    const files = targets.map((h) => writeConfig(h, process.cwd(), plan));
    process.stdout.write(json ? `${JSON.stringify({ name: plan.name, wrote: files })}\n` : `wrote ${files.join(", ")} (server "${plan.name}"; secrets are env references or <PLACEHOLDERS>, set them yourself)\n`);
    return;
  }
  if (json) process.stdout.write(`${JSON.stringify({ name: plan.name, url: plan.url, command: plan.url ? undefined : "npx", args: plan.url ? undefined : plan.args, env: plan.envNames, snippets: Object.fromEntries(HARNESSES.map((h) => [h, snippet(h, plan)])) })}\n`);
  else process.stdout.write(`${targets.map((h) => snippet(h, plan)).join("\n\n")}\n`);
}
