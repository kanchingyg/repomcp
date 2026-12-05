import type { RepomcpTool } from "./types.js";

/** What a tool lets the caller do. Mutate, exec and secret all require --allow-write. */
export type CapabilityClass =
  | "read"
  | "search"
  | "navigate"
  | "mutate"
  | "exec"
  | "secret"
  | "internal";

export type ToolKind =
  | "builtin"
  | "meta"
  | "api"
  | "graphql"
  | "code"
  | "npm"
  | "task"
  | "cli"
  | "readme"
  | "doc"
  | "data"
  | "legacy"
  | "other";

export type ToolFacts = {
  name: string;
  kind: ToolKind;
  description: string;
  lang?: string;
  method?: string;
  route?: string;
  sourceFile?: string;
  /** Exported symbol, lowercased and without word boundaries for code_* tools. */
  symbol?: string;
  /** Original camelCase symbol when the description carries it. */
  rawSymbol?: string;
  paramNames: string[];
  requiredParams: string[];
  documentedDescription: boolean;
};

export type ToolVerdict = {
  name: string;
  kind: ToolKind;
  class: CapabilityClass;
  /** 0-100, higher is more useful to an agent. */
  score: number;
  noise: boolean;
  /** True when the tool must stay hidden and blocked unless --allow-write. */
  requiresWrite: boolean;
  reasons: string[];
  method?: string;
  route?: string;
  sourceFile?: string;
  duplicateOf?: string;
};

export type CurateContext = {
  /** package.json script names documented in the README (boosts matching npm tools). */
  documentedScripts?: Set<string>;
};

export const BUILTIN_TOOL_NAMES = new Set([
  "repo_status",
  "list_tree",
  "read_file",
  "search_code",
  "run_script",
]);
export const META_TOOL_NAMES = new Set(["search_tools", "describe_tool", "call_tool"]);
const DOC_TOOL_NAMES = new Set(["search_repo_docs", "list_repo_symbols", "read_symbol_source"]);
const DATA_TOOL_NAMES = new Set(["db_schema", "db_query_readonly", "data_sample", "csv_filter"]);

const HTTP_METHODS = "get|post|put|patch|delete|head|options";
const API_NAME_RE = new RegExp(`^api_(${HTTP_METHODS})_`);
const CODE_NAME_RE = /^code_(ts|js|py|go|rust|sh)_/;
const TASK_PREFIX_RE = /^(make|just|task|poe|py_script|cargo_run|compose_up|compose_logs)_/;
const LEGACY_DESC_RE = /^Invoke exported function (\w+)$/;
const SOURCE_RE = /\(([^()\s]+\.[A-Za-z0-9]+)\)\s*$/;

function sanitizePart(s: string): string {
  return s
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function basenameNoExt(p: string): string {
  const base = p.split("/").pop() ?? p;
  return base.replace(/\.[^.]+$/, "");
}

/** Pull the structural facts the rules need out of a generated tool. */
export function extractFacts(tool: RepomcpTool): ToolFacts {
  const name = tool.name;
  const description = tool.description ?? "";
  const props = tool.inputSchema?.properties ?? {};
  const facts: ToolFacts = {
    name,
    kind: "other",
    description,
    paramNames: Object.keys(props),
    requiredParams: tool.inputSchema?.required ?? [],
    documentedDescription: false,
  };
  const src = description.match(SOURCE_RE);
  if (src) facts.sourceFile = src[1];

  if (BUILTIN_TOOL_NAMES.has(name)) {
    facts.kind = "builtin";
    facts.documentedDescription = true;
    return facts;
  }
  if (META_TOOL_NAMES.has(name)) {
    facts.kind = "meta";
    facts.documentedDescription = true;
    return facts;
  }
  if (DOC_TOOL_NAMES.has(name)) {
    facts.kind = "doc";
    facts.documentedDescription = true;
    return facts;
  }
  if (DATA_TOOL_NAMES.has(name)) {
    facts.kind = "data";
    facts.documentedDescription = true;
    return facts;
  }

  const api = name.match(API_NAME_RE);
  if (api) {
    facts.kind = "api";
    facts.method = api[1].toUpperCase();
    const route = description.match(
      /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^\s(]*)/,
    );
    facts.route = route?.[1] ?? "/" + name.replace(API_NAME_RE, "").replace(/_/g, "/");
    facts.documentedDescription = true;
    return facts;
  }
  if (/^graphql_(query|mutation)_/.test(name)) {
    facts.kind = "graphql";
    facts.method = name.startsWith("graphql_mutation_") ? "POST" : "GET";
    facts.documentedDescription = true;
    return facts;
  }
  if (name.startsWith("cf_inspect_")) {
    facts.kind = "other";
    facts.documentedDescription = true;
    return facts;
  }

  const code = name.match(CODE_NAME_RE);
  if (code) {
    facts.kind = "code";
    facts.lang = code[1];
    const generic = /^\[\w+\] Invoke exported function (\w+) \(/.exec(description);
    if (generic) facts.rawSymbol = generic[1];
    facts.documentedDescription = !generic && !/^\[\w+\]\s*$/.test(description) && !description.includes("*/");
    let rest = name.slice(code[0].length);
    if (facts.sourceFile) {
      const stem = sanitizePart(basenameNoExt(facts.sourceFile));
      if (stem && rest.startsWith(`${stem}_`)) rest = rest.slice(stem.length + 1);
    }
    facts.symbol = rest.replace(/_\d+$/, "");
    return facts;
  }

  if (name.startsWith("npm_script_")) {
    facts.kind = "npm";
    facts.symbol = name.slice("npm_script_".length);
    return facts;
  }
  if (TASK_PREFIX_RE.test(name)) {
    facts.kind = "task";
    facts.symbol = name.replace(TASK_PREFIX_RE, "");
    return facts;
  }
  if (name.startsWith("cli_")) {
    facts.kind = "cli";
    facts.symbol = name.slice(4);
    return facts;
  }
  if (name.startsWith("readme_")) {
    facts.kind = "readme";
    facts.documentedDescription = true;
    return facts;
  }
  const legacy = description.match(LEGACY_DESC_RE);
  if (legacy) {
    facts.kind = "legacy";
    facts.rawSymbol = legacy[1];
    facts.symbol = legacy[1].toLowerCase();
    return facts;
  }
  facts.documentedDescription = description.length > 0;
  return facts;
}

const TEST_DIR_RE =
  /(^|\/)(tests?|__tests__|e2e|specs?|fixtures?|mocks?|__mocks__|__snapshots__|stories|storybook|cypress|playwright|testing|testutils?)(\/|$)/i;
const TEST_FILE_RE = /(\.(test|spec|e2e|stories)\.[a-z]+$)|((^|\/)(test_[^/]+\.py|[^/]+_test\.(py|go)|conftest\.py)$)/i;
const GENERATED_DIR_RE = /(^|\/)(\.wrangler|\.open-next|\.next|\.output|\.svelte-kit|\.turbo|\.cache|tmp|temp|out|coverage|generated|__generated__)(\/|$)/i;
const HELPER_DIR_RE =
  /(^|\/)(scripts?|tools?|bench(marks?)?|examples?|scratch|review|scout|redteam[^/]*|seed[^/]*|sim|dev|devtools|migrations?|spikes?|vendor|third_party|generated|__generated__)(\/|$)/i;

/** Classify a repo-relative path as test code, helper code, or normal source. */
export function classifyPath(path: string | undefined): "test" | "helper" | "source" | "generated" {
  if (!path) return "source";
  const p = path.replace(/\\/g, "/");
  if (GENERATED_DIR_RE.test(p)) return "generated";
  if (TEST_DIR_RE.test(p) || TEST_FILE_RE.test(p)) return "test";
  if (HELPER_DIR_RE.test(p)) return "helper";
  return "source";
}

const SECRET_TOKENS = new Set([
  "otp",
  "passkey",
  "passkeys",
  "session",
  "sessions",
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "passwd",
  "credential",
  "credentials",
  "login",
  "logout",
  "signup",
  "invite",
  "auth",
  "authentication",
  "authenticate",
  "cookie",
  "cookies",
  "challenge",
  "csrf",
  "jwt",
  "hmac",
  "encrypt",
  "decrypt",
  "webauthn",
  "bearer",
  "apikey",
  "oauth",
  "sso",
]);
/** Substrings long enough to match inside jammed lowercase symbols like createsession. */
const SECRET_SUBSTRINGS = [
  "passkey",
  "password",
  "secret",
  "webauthn",
  "cookie",
  "encrypt",
  "decrypt",
  "credential",
  "bearer",
  "session",
  "authenticat",
  "apikey",
];

/** True when a name or route looks like auth, session, secret or OTP plumbing. */
export function looksSecretBearing(text: string): boolean {
  const lower = text.toLowerCase();
  for (const tok of lower.split(/[^a-z0-9]+/)) {
    if (tok && (SECRET_TOKENS.has(tok) || tok.startsWith("otp") || tok.endsWith("otp"))) return true;
  }
  return SECRET_SUBSTRINGS.some((s) => lower.includes(s));
}

const INTERNAL_LEAD_RE =
  /^(assert|hash|test|mock|fake|stub|spy|setup|teardown|before|after|fixture|timing|internal|debug)(_|$)/;
const INTERNAL_JAMMED_RE =
  /^(assert|hash|mock|fake|stub|spy|teardown|fixture|timingsafe|internal)/;
const GENERIC_SYMBOLS = new Set([
  "noop",
  "identity",
  "sleep",
  "delay",
  "debounce",
  "throttle",
  "cn",
  "clsx",
  "tostring",
  "stringify",
  "isnil",
  "isnull",
  "isobject",
  "isstring",
  "isnumber",
  "main",
  "run",
  "init",
  "handler",
  "default",
  "tojson",
  "newid",
  "uuid",
  "now",
]);
const MUTATE_VERBS = [
  "write",
  "delete",
  "remove",
  "update",
  "create",
  "insert",
  "upsert",
  "save",
  "send",
  "set",
  "put",
  "post",
  "register",
  "restore",
  "purge",
  "revoke",
  "drop",
  "reset",
  "apply",
  "deploy",
  "publish",
  "migrate",
  "import",
  "seed",
  "append",
  "emit",
  "dispatch",
  "consume",
  "store",
  "acquire",
  "release",
  "mint",
  "issue",
  "commit",
  "persist",
  "flush",
  "kill",
  "truncate",
  "destroy",
  "clear",
  "close",
  "attach",
  "entregar",
  "guardar",
  "borrar",
  "eliminar",
  "crear",
  "anular",
  "registrar",
];
const EXEC_VERBS = ["run", "exec", "execute", "spawn", "invoke", "start", "launch", "inject"];
const SEARCH_VERBS = ["search", "find", "query", "lookup", "filter", "match", "grep", "scan"];
const NAVIGATE_VERBS = ["list", "tree", "browse", "walk", "describe", "resolve", "open"];

function startsWithVerb(symbol: string, verbs: string[]): boolean {
  const s = symbol.toLowerCase();
  const firstToken = s.split("_")[0];
  return verbs.some((v) => firstToken === v || (firstToken.length > v.length && firstToken.startsWith(v) && v.length >= 4));
}

function methodClass(method: string): "read" | "mutate" {
  return method === "GET" || method === "HEAD" || method === "OPTIONS" ? "read" : "mutate";
}

const DANGEROUS_SCRIPT_RE =
  /(deploy|publish|release|migrate|remote|bootstrap|prod|push|seed|reset|drop|clean|purge|wipe|install|e2e|write|backup|restore|sim_load|load)/i;
const SAFE_SCRIPT_RE = /^(typecheck|type_check|types|lint|test|tests|test_unit|check|verify|build|format_check|fmt_check|preview|doc|docs)$/i;

export function isPlumbingRoute(route: string | undefined): boolean {
  if (!route) return false;
  return /\/(auth|login|logout|signup|otp|passkey|token|session|invite|oauth|webhook|webhooks)(\/|$|-)/i.test(route);
}

/** Score and classify a single tool (no cross-tool duplicate detection). */
export function classifyTool(tool: RepomcpTool, ctx: CurateContext = {}): ToolVerdict {
  const f = extractFacts(tool);
  const reasons: string[] = [];
  let cls: CapabilityClass = "read";
  let score = 30;

  const verdict = (): ToolVerdict => {
    score = Math.max(0, Math.min(100, Math.round(score)));
    const requiresWrite =
      cls === "mutate" || cls === "exec" || cls === "secret" || Boolean(tool.mutates);
    const noise = cls === "internal" || cls === "secret" || score < 20;
    return {
      name: tool.name,
      kind: f.kind,
      class: cls,
      score,
      noise,
      requiresWrite,
      reasons,
      method: f.method,
      route: f.route,
      sourceFile: f.sourceFile,
    };
  };

  switch (f.kind) {
    case "meta": {
      cls = "navigate";
      score = 100;
      reasons.push("meta-tool");
      return verdict();
    }
    case "builtin": {
      if (f.name === "run_script") {
        cls = "exec";
        score = 95;
        reasons.push("executes scripts, gated by --allow-write");
      } else if (f.name === "search_code") {
        cls = "search";
        score = 99;
      } else if (f.name === "repo_status") {
        cls = "read";
        score = 99;
      } else {
        cls = "navigate";
        score = 98;
      }
      reasons.push("generic fallback tool");
      return verdict();
    }
    case "doc": {
      cls = f.name === "search_repo_docs" ? "search" : "navigate";
      score = 88;
      reasons.push("documentation index");
      return verdict();
    }
    case "data": {
      cls = f.name === "csv_filter" || f.name === "db_query_readonly" ? "search" : "read";
      if (tool.mutates) {
        cls = "mutate";
        reasons.push("data tool marked mutating");
      }
      score = 82;
      reasons.push("data source");
      return verdict();
    }
    case "readme": {
      cls = tool.mutates || tool.annotations?.readOnlyHint === false ? "exec" : "read";
      score = cls === "exec" ? 62 : 74;
      reasons.push("documented in README");
      return verdict();
    }
    default:
      break;
  }

  const pathKind = classifyPath(f.sourceFile);
  const symbol = f.symbol ?? "";

  if (f.kind === "api" || f.kind === "graphql") {
    const method = f.method ?? "GET";
    cls = methodClass(method);
    score = cls === "read" ? 50 : 35;
    if (cls === "mutate") {
      reasons.push(`${method} mutates (strict by HTTP method)`);
    }
    if (method === "DELETE") reasons.push("destructive DELETE route");
    const route = f.route ?? "";
    if (classifyPath(f.sourceFile) === "generated" || classifyPath(f.sourceFile) === "test") {
      cls = "internal";
      score = 5;
      reasons.push("route found in generated or test output");
      return verdict();
    }
    if (route === "*" || route === "/*" || route === "/" + "*" || /^\/?\*/.test(route) || /^api_[a-z]+_*$/.test(f.name)) {
      cls = "internal";
      score = 5;
      reasons.push("wildcard catch-all route");
      return verdict();
    }
    const segments = route.split("/").filter(Boolean);
    const paramSegs = segments.filter((s) => s.startsWith(":") || s.startsWith("{")).length;
    const staticSegs = segments.length - paramSegs;
    const staticDepth = segments.filter((s) => !s.startsWith(":") && !s.startsWith("{") && !/^v\d+$/.test(s)).length;
    if (cls === "read") {
      if (paramSegs === 0) {
        score += 14;
        reasons.push("no path params (collection or status endpoint)");
      }
      if (staticDepth <= 2) score += 10;
      else score -= Math.min(20, (staticDepth - 2) * 4);
      if (/(^|\/)(health|status|me|config|plans|entitlements|summary|stats|version|info)(\/|$)/i.test(route)) score += 10;
      if (/\/(rucs?|tenants?|users?|orgs?|accounts?)\/:?\{?\w+\}?\//.test(route) && paramSegs > 0) score -= 4;
    } else {
      score -= Math.min(10, staticSegs);
    }
    if (isPlumbingRoute(route) || looksSecretBearing(route)) {
      cls = "secret";
      score -= 30;
      reasons.push("auth/session/secret plumbing route");
    }
    if (/\/(internal|dev|debug|test|_)\b/i.test(route)) {
      if (cls !== "secret") cls = "internal";
      score -= 35;
      reasons.push("internal/dev route");
    }
    return verdict();
  }

  if (f.kind === "code" || f.kind === "legacy") {
    if (pathKind === "test" || pathKind === "generated") {
      cls = "internal";
      score = 5;
      reasons.push(pathKind === "test" ? "under test/e2e/fixtures path" : "generated or build output path");
      return verdict();
    }
    score = f.kind === "legacy" ? 20 : 38;
    if (pathKind === "helper") {
      score -= 22;
      reasons.push("helper/scripts/tools directory");
    }
    const base = (f.rawSymbol ?? symbol).toLowerCase();
    const lead = f.rawSymbol ? camelToSnake(f.rawSymbol) : symbol;
    if (GENERIC_SYMBOLS.has(base)) {
      score -= 25;
      reasons.push("trivially generic name");
    }
    if (INTERNAL_LEAD_RE.test(lead)) {
      cls = "internal";
      score = Math.min(score, 10);
      reasons.push("internal helper naming (assert_/hash_/mock_/...)");
      return verdict();
    }
    if (!f.rawSymbol && INTERNAL_JAMMED_RE.test(symbol)) {
      cls = "internal";
      score = Math.min(score, 10);
      reasons.push("internal helper naming");
      return verdict();
    }
    if (looksSecretBearing(lead) || looksSecretBearing(symbol)) {
      cls = "secret";
      reasons.push("auth/session/secret/OTP plumbing");
      score = Math.min(score, 12);
      return verdict();
    }
    if (startsWithVerb(lead, MUTATE_VERBS) || startsWithVerb(symbol, MUTATE_VERBS)) {
      cls = "mutate";
      reasons.push("name starts with a mutating verb");
    } else if (startsWithVerb(lead, EXEC_VERBS)) {
      cls = "exec";
      reasons.push("name suggests running something");
    } else if (startsWithVerb(lead, SEARCH_VERBS) || startsWithVerb(symbol, SEARCH_VERBS)) {
      cls = "search";
      score += 6;
    } else if (startsWithVerb(lead, NAVIGATE_VERBS)) {
      cls = "navigate";
      score += 4;
    }
    if (tool.mutates && cls !== "mutate" && cls !== "exec") {
      cls = "mutate";
      reasons.push("adapter marked it mutating");
    }
    if (/^(is|has|should|can)_/.test(lead) && cls === "read") {
      score -= 12;
      reasons.push("boolean predicate helper");
    }
    if (f.documentedDescription) {
      score += 14;
      reasons.push("has a doc comment");
    } else if (f.kind === "code") {
      score -= 4;
    }
    if (/(^|\/)(src|lib|app|api|core|packages\/[^/]+\/src)\//.test(f.sourceFile ?? "")) score += 6;
    if (/(^|\/)(index|main|mod|lib|api)\.[a-z]+$/i.test(f.sourceFile ?? "")) score += 6;
    if (f.paramNames.length === 0) score -= 3;
    if (f.requiredParams.length > 4) score -= 6;
    return verdict();
  }

  if (f.kind === "npm" || f.kind === "task" || f.kind === "cli") {
    cls = "exec";
    reasons.push("runs a process");
    score = 40;
    if (f.kind === "npm") {
      if (SAFE_SCRIPT_RE.test(symbol)) {
        score += 22;
        reasons.push("standard dev script");
      }
      if (DANGEROUS_SCRIPT_RE.test(symbol)) {
        score -= 12;
        reasons.push("script name suggests side effects");
      }
      if (ctx.documentedScripts?.has(symbol)) {
        score += 15;
        reasons.push("documented in README");
      }
    }
    return verdict();
  }

  // other: cf_inspect etc.
  cls = tool.mutates ? "mutate" : "read";
  score = 35;
  return verdict();
}

function camelToSnake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

export type CurationResult = {
  verdicts: ToolVerdict[];
  byName: Map<string, ToolVerdict>;
};

/** Classify every tool, then demote duplicates (legacy export scan vs polyglot code tools, name_2 clones). */
export function classifyAll(tools: RepomcpTool[], ctx: CurateContext = {}): CurationResult {
  const verdicts = tools.map((t) => classifyTool(t, ctx));
  const byName = new Map(verdicts.map((v) => [v.name, v]));

  const codeSymbols = new Map<string, string>();
  tools.forEach((t) => {
    const f = extractFacts(t);
    if (f.kind === "code" && f.rawSymbol) {
      const key = f.rawSymbol.toLowerCase();
      if (!codeSymbols.has(key)) codeSymbols.set(key, t.name);
    }
  });
  const sourceSeen = new Map<string, string>();
  tools.forEach((t, i) => {
    const f = extractFacts(t);
    const v = verdicts[i];
    if (f.kind === "legacy" && f.rawSymbol) {
      const twin = codeSymbols.get(f.rawSymbol.toLowerCase());
      if (twin) markDuplicate(v, twin);
    }
    if (f.kind === "code" && f.sourceFile && f.symbol) {
      const key = `${f.sourceFile}::${f.symbol}`;
      const first = sourceSeen.get(key);
      if (first) markDuplicate(v, first);
      else sourceSeen.set(key, t.name);
    }
    if (f.kind === "api" && f.method && f.route) {
      const key = `${f.method} ${f.route.replace(/[:{}]/g, "")}`;
      const first = sourceSeen.get(key);
      if (first) markDuplicate(v, first);
      else sourceSeen.set(key, t.name);
    }
  });
  return { verdicts, byName };
}

function markDuplicate(v: ToolVerdict, of: string): void {
  v.duplicateOf = of;
  v.noise = true;
  v.score = Math.min(v.score, 8);
  v.reasons.push(`duplicate of ${of}`);
}

export type SelectOptions = {
  allowWrite: boolean;
  /** Max curated default tools (pinned tools always included). Default 32. */
  limit?: number;
  /** Per-kind soft caps to keep the default list diverse. */
  caps?: Partial<Record<ToolKind, number>>;
};

const DEFAULT_CAPS: Partial<Record<ToolKind, number>> = {
  api: 8,
  graphql: 2,
  code: 5,
  legacy: 0,
  npm: 4,
  task: 3,
  cli: 2,
  readme: 6,
  other: 2,
};

/** True for tools that must never be shown or run without --allow-write. */
export function isHiddenWithoutWrite(v: ToolVerdict, allowWrite: boolean): boolean {
  return v.requiresWrite && !allowWrite;
}

/** Pick the small default tools/list set, ranked by score with per-kind caps. */
export function selectDefaultTools(
  tools: RepomcpTool[],
  curation: CurationResult,
  opts: SelectOptions,
): RepomcpTool[] {
  const limit = opts.limit ?? 32;
  const caps = { ...DEFAULT_CAPS, ...opts.caps };
  const chosen: RepomcpTool[] = [];
  const used = new Map<ToolKind, number>();
  const pinned = (v: ToolVerdict) => v.kind === "meta" || v.kind === "builtin";

  const pool = tools
    .map((t) => ({ t, v: curation.byName.get(t.name)! }))
    .filter(({ v }) => v !== undefined);

  for (const { t, v } of pool) {
    if (!pinned(v)) continue;
    if (isHiddenWithoutWrite(v, opts.allowWrite)) continue;
    chosen.push(t);
  }
  const ranked = pool
    .filter(({ v }) => !pinned(v) && !v.noise && !isHiddenWithoutWrite(v, opts.allowWrite))
    .sort((a, b) => b.v.score - a.v.score || a.t.name.localeCompare(b.t.name));
  for (const { t, v } of ranked) {
    if (chosen.length >= limit) break;
    const cap = caps[v.kind] ?? Infinity;
    const n = used.get(v.kind) ?? 0;
    if (n >= cap) continue;
    used.set(v.kind, n + 1);
    chosen.push(t);
  }
  return chosen;
}

/** Normalise a tool for exposure: mutating classes become mutates:true with honest annotations. */
export function applyVerdict(
  tool: RepomcpTool,
  v: ToolVerdict,
  note?: string,
): RepomcpTool {
  const cut = tool.description.indexOf("*/");
  let description = cut > 0 ? tool.description.slice(0, cut).trim() : tool.description;
  if (cut > 0) {
    const src = tool.description.match(/\(([^()\s]+\.[A-Za-z0-9]+)\)\s*$/);
    if (src) description += ` (${src[1]})`;
  }
  if (note) description += ` ${note}`;
  const base = description === tool.description ? tool : { ...tool, description };
  if (!v.requiresWrite) return base;
  return {
    ...base,
    mutates: true,
    annotations: {
      ...base.annotations,
      readOnlyHint: false,
      destructiveHint: base.annotations?.destructiveHint ?? v.method === "DELETE",
    },
  };
}
