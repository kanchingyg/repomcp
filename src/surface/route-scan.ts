import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type FoundRoute = { method: string; path: string; file: string };

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage", "build", ".next", "vendor", ".venv", "venv", "target", "__pycache__"]);
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 1024 * 1024;
const CODE = /\.(ts|tsx|js|jsx|mjs|mts|py|go|rs)$/i;
const METHODS = "get|post|put|patch|delete";

const NAMED_RECEIVER = new RegExp(`(?:^|[^\\w])(?:app|router|api|server|fastify)\\.(${METHODS}|all)\\s*\\(\\s*['"\`](\\/[^'"\`]*)['"\`]`, "gim");
const ANY_RECEIVER = new RegExp(`(?:^|[^\\w.@])\\w+\\.(${METHODS})\\s*\\(\\s*['"\`](\\/[^'"\`\\s]*)['"\`]`, "gm");
const DECORATOR = new RegExp(`@\\w+\\.(${METHODS})\\s*\\(\\s*['"](\\/[^'"]*)['"]`, "gm");
const FLASK = /@\w+\.route\s*\(\s*['"](\/[^'"]*)['"](?:\s*,\s*methods\s*=\s*[[(]([^\])]*)[\])])?/gm;
// gin, echo and fiber (`r.GET("/x", h)`), chi (`r.Get`), gorilla and net/http (`HandleFunc`)
const GO_ROUTE = /\b\w+\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\(\s*"(\/[^"]*)"/g;
const GO_WEB = /gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux/;
// rocket, actix-web, poem and salvo attribute macros: `#[get("/items/<id>?<q>")]`. The mount prefix lives elsewhere, so these paths are relative to it.
const RUST_ATTR = new RegExp(`#\\[(${METHODS})\\(\\s*"(\\/[^"?]*)`, "g");
const RUST_WEB = /\b(rocket|actix_web|poem|salvo)\b/;
const ROUTER_LIB = /\b(express|hono|fastify|koa|koa-router|itty-router|elysia|flask|fastapi|starlette|aiohttp|sanic|bottle)\b/i;

/** Sample code in comments and docstrings is not a route. */
export function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/("""|''')[\s\S]*?\1/g, " ").replace(/^\s*(\/\/|#).*$/gm, "");
}

/** Next `app/**\/route.ts`, Astro `src/pages/api/x.ts` and SvelteKit `src/routes/x/+server.ts` file routes. */
export function fileRoutePath(rel: string): string | null {
  const next = /(?:^|\/)(?:src\/)?app\/(.+)\/route\.(?:ts|tsx|js|jsx|mts)$/i.exec(rel);
  const astro = /(?:^|\/)src\/pages\/(api\/.+?)\.(?:ts|js|mts)$/.exec(rel);
  const kit = /(?:^|\/)src\/routes\/(.*?)\/?\+server\.(?:ts|js)$/.exec(rel);
  let raw: string | null = null;
  if (next) raw = next[1].split("/")[0] === "api" ? next[1] : `api/${next[1]}`;
  else if (astro) raw = astro[1].replace(/\/index$/, "");
  else if (kit) raw = kit[1];
  if (raw === null) return null;
  return `/${raw.replace(/\[\.\.\.(\w+)\]/g, "{$1}").replace(/\[(\w+)\]/g, "{$1}")}`.replace(/\/$/, "") || "/";
}

/** Routes declared in one source file's text. */
export function scanSource(rawText: string): { method: string; path: string }[] {
  const text = stripComments(rawText);
  const out: { method: string; path: string }[] = [];
  // shortcut: one APIRouter prefix per file applies to its decorators; upgrade for include_router(prefix=) across files
  const prefixes = [...text.matchAll(/APIRouter\([^)]*?prefix\s*=\s*['"]([^'"]+)['"]/g)].map((x) => x[1]);
  const prefix = prefixes.length === 1 ? prefixes[0].replace(/\/$/, "") : "";
  const add = (method: string, path: string) => {
    const m = method.toUpperCase();
    for (const x of m === "ALL" ? ["GET", "POST", "PUT", "PATCH", "DELETE"] : [m]) out.push({ method: x, path });
  };
  for (const m of text.matchAll(NAMED_RECEIVER)) add(m[1], (m[0].startsWith("@") ? prefix : "") + m[2]);
  if (RUST_WEB.test(text)) for (const m of text.matchAll(RUST_ATTR)) add(m[1], m[2].replace(/<(\w+)(?:\.\.)?>/g, "{$1}"));
  if (GO_WEB.test(text)) for (const m of text.matchAll(GO_ROUTE)) add(m[1], m[2].replace(/:(\w+)/g, "{$1}"));
  if (ROUTER_LIB.test(text)) {
    for (const m of text.matchAll(ANY_RECEIVER)) add(m[1], m[2]);
    for (const m of text.matchAll(DECORATOR)) add(m[1], prefix + m[2]);
    for (const m of text.matchAll(FLASK)) for (const method of m[2] ? [...m[2].matchAll(/['"](\w+)['"]/g)].map((x) => x[1]) : ["GET"]) add(method, m[1]);
  }
  return out;
}

function walk(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length && files.length < MAX_FILES) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e)) continue;
      const abs = join(dir, e);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(abs);
      else if (st.isFile() && st.size <= MAX_FILE_BYTES && CODE.test(e)) files.push(abs);
    }
  }
  return files;
}

/** Every route found by scanning a repo's source, one entry per method + path. */
export function scanRoutes(root: string): FoundRoute[] {
  const seen = new Set<string>();
  const out: FoundRoute[] = [];
  for (const abs of walk(root)) {
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const file = relative(root, abs).split(sep).join("/");
    const found = scanSource(text);
    const filePath = fileRoutePath(file);
    if (filePath) for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) found.push({ method: m[1], path: filePath });
    for (const r of found) {
      const key = `${r.method} ${r.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...r, file });
    }
  }
  return out;
}
