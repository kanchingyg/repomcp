import type { JsonSchema, RepomcpTool } from "../types.js";
import { sanitizeSchema } from "./schema.js";
import type { Surface } from "./types.js";

const PLUMBING_PATH = /\((?:GET|HEAD) \/(?:openapi|swagger|api-docs|redoc|docs|favicon\.ico)(?:\.json|\.ya?ml)?[,)]/i;
const PLUMBING_NAME = /(^|_)(help|completion|completions|man|mangen|__complete)$/;
const NOISE_FLAGS = new Set(["help", "version", "h", "v", "flag_h", "flag_v", "install_completion", "show_completion"]);
const DESTRUCTIVE = /(^|_)(delete|remove|rm|destroy|drop|purge|truncate|kill|prune|uninstall|erase|reset|clean)(_|$)/;
const FACTS = /\s*(\((?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) [^()]*\)|\(route found in [^()]*\))\s*$/;
const MAX_SENTENCE = 200;

/** One plain sentence of purpose, then the trailing call facts "(GET /x, needs auth)". */
export function cleanDescription(raw: string, name: string): string {
  // A README example at the end is verbatim: no markdown stripping (it would eat underscores) and no sentence cut.
  const eg = /\s*\(example: ([^]*)\)\s*$/.exec(raw);
  if (eg) return `${cleanDescription(raw.slice(0, eg.index), name)} (example: ${eg[1].replace(/\s+/g, " ").trim()})`;
  let text = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]{1,3}(\S[^`*_]*)[`*_]{1,3}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const facts = FACTS.exec(text)?.[1];
  if (facts) text = text.slice(0, text.length - FACTS.exec(text)![0].length).trim();
  let sentence = text.split(/(?<=[.!?])\s+/)[0] ?? "";
  if (sentence.length > MAX_SENTENCE) sentence = `${sentence.slice(0, MAX_SENTENCE - 3).trimEnd()}...`;
  sentence = sentence.replace(/[.\s]+$/, "");
  if (!sentence) sentence = name.replace(/_/g, " ");
  return facts ? `${sentence} ${facts}` : sentence;
}

function cleanSchema(schema: JsonSchema): JsonSchema {
  const props = Object.fromEntries(
    Object.entries(schema.properties ?? {})
      .filter(([k]) => !NOISE_FLAGS.has(k))
      .map(([k, v]) => {
        const p = { ...v } as Record<string, unknown>;
        delete p.title;
        for (const key of Object.keys(p)) if (p[key] === undefined || p[key] === "") delete p[key];
        if (typeof p.description === "string" && /^Positional: /.test(p.description)) delete p.description;
        // An optional parameter can simply be left out, so "X or null" is just X.
        const any = p.anyOf as { type?: string }[] | undefined;
        if (Array.isArray(any) && any.length === 2 && !(schema.required ?? []).includes(k) && any.some((a) => a.type === "null")) {
          delete p.anyOf;
          Object.assign(p, any.find((a) => a.type !== "null"));
        }
        return [k, p];
      }),
  ) as JsonSchema["properties"];
  const required = (schema.required ?? []).filter((r) => props && r in props);
  const out = sanitizeSchema({ ...schema, properties: props } as JsonSchema);
  if (required.length) out.required = required;
  else delete out.required;
  return out;
}

/** The test every generated tool must pass, applied to every surface: real operation, clear purpose, minimal inputs, honest effect. */
export function refineTools(tools: RepomcpTool[]): { tools: RepomcpTool[]; dropped: { name: string; why: string }[] } {
  const dropped: { name: string; why: string }[] = [];
  const out: RepomcpTool[] = [];
  const names = new Set<string>();
  const calls = new Set<string>();
  for (const t of tools) {
    if (PLUMBING_PATH.test(t.description) || PLUMBING_NAME.test(t.name)) {
      dropped.push({ name: t.name, why: "describes the API/CLI itself, not an operation" });
      continue;
    }
    const call = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^\s,)]*/.exec(t.description)?.[0];
    if (call && calls.has(call)) {
      dropped.push({ name: t.name, why: `duplicate of ${call}` });
      continue;
    }
    if (call) calls.add(call);
    let name = t.name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[^A-Za-z]+/, (m) => `t${m.replace(/^_+/, "_")}`).slice(0, 64) || "tool";
    for (let n = 2; names.has(name); n++) name = `${name.slice(0, 60)}_${n}`;
    names.add(name);
    const mutates = Boolean(t.mutates);
    out.push({
      ...t,
      name,
      description: cleanDescription(t.description, name),
      inputSchema: cleanSchema(t.inputSchema),
      mutates,
      annotations: {
        ...t.annotations,
        readOnlyHint: !mutates,
        destructiveHint: mutates && (DESTRUCTIVE.test(name) || /\(DELETE /.test(t.description)),
      },
    });
  }
  return { tools: out, dropped };
}

/** Apply the essence rules to a surface in place, keeping handlers under their (possibly renamed) tool names. */
export function refineSurface(s: Surface): Surface {
  const originals = s.tools.map((t) => t.name);
  const { tools, dropped } = refineTools(s.tools);
  const handlers: Surface["handlers"] = {};
  // refineTools keeps order, so survivors line up with their original handlers
  let i = 0;
  const droppedNames = new Set(dropped.map((d) => d.name));
  for (const orig of originals) {
    if (droppedNames.has(orig)) continue;
    const t = tools[i++];
    if (s.handlers[orig]) handlers[t.name] = s.handlers[orig];
  }
  s.tools = tools;
  s.handlers = handlers;
  if (dropped.length) s.notes.push(`Left out ${dropped.length} tool(s): ${dropped.slice(0, 5).map((d) => `${d.name} (${d.why})`).join("; ")}${dropped.length > 5 ? "; ..." : ""}.`);
  return s;
}
