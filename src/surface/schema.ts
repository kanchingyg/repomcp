/**
 * Make any schema a spec or a server hands us valid JSON Schema before an agent sees it.
 * Real specs carry `enum: []`, `required: []`, `type: "file"`, bad regexes, boolean exclusive bounds,
 * dangling bounds. Each rule drops or repairs one keyword; the meaning of valid parts is untouched.
 * In place and idempotent (shared spec objects are visited once).
 */
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const SCHEMA_MAP = new Set(["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"]);
const SCHEMA_LIST = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_ONE = new Set(["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "additionalItems", "unevaluatedProperties", "unevaluatedItems"]);
const NON_NEG_INT = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minContains", "maxContains"];
const NUMERIC = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];
const seen = new WeakSet<object>();

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function sanitizeSchema<T>(node: T): T {
  if (!isObj(node) || seen.has(node)) return node;
  seen.add(node);
  const o = node as Record<string, unknown>;

  for (const [flag, bound] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
    if (typeof o[flag] === "boolean") {
      if (o[flag] && typeof o[bound] === "number") {
        o[flag] = o[bound];
        delete o[bound];
      } else delete o[flag];
    }
  }
  for (const k of NUMERIC) if (k in o && typeof o[k] !== "number") typeof o[k] === "string" && o[k] !== "" && Number.isFinite(Number(o[k])) ? (o[k] = Number(o[k])) : delete o[k];
  if (typeof o.multipleOf === "number" && !(o.multipleOf > 0)) delete o.multipleOf;
  for (const k of NON_NEG_INT) if (k in o && !(Number.isInteger(o[k]) && (o[k] as number) >= 0)) delete o[k];

  if ("type" in o) {
    const fix = (t: unknown) => (t === "file" ? "string" : t === "int" ? "integer" : t === "bool" ? "boolean" : t);
    if (Array.isArray(o.type)) {
      const ts = [...new Set(o.type.map(fix))].filter((t): t is string => typeof t === "string" && TYPES.has(t));
      if (ts.length === 0) delete o.type;
      else o.type = ts.length === 1 ? ts[0] : ts;
    } else {
      const t = fix(o.type);
      if (typeof t === "string" && TYPES.has(t)) o.type = t;
      else delete o.type;
    }
  }
  if ("enum" in o) {
    if (!Array.isArray(o.enum) || o.enum.length === 0) delete o.enum;
    else {
      const uniq = new Map(o.enum.map((v) => [JSON.stringify(v), v]));
      o.enum = [...uniq.values()];
    }
  }
  if ("required" in o) {
    const r = o.required;
    const names = Array.isArray(r) ? [...new Set(r.filter((x): x is string => typeof x === "string"))] : [];
    if (names.length) o.required = names;
    else delete o.required;
  }
  if (typeof o.pattern === "string") {
    try {
      new RegExp(o.pattern, "u");
    } catch {
      delete o.pattern;
    }
  } else if ("pattern" in o) delete o.pattern;
  if ("format" in o && typeof o.format !== "string") delete o.format;
  for (const k of ["title", "description", "$comment"]) if (k in o && typeof o[k] !== "string") delete o[k];
  if ("uniqueItems" in o && typeof o.uniqueItems !== "boolean") delete o.uniqueItems;
  if (typeof o.minimum === "number" && typeof o.maximum === "number" && o.minimum > o.maximum) {
    delete o.minimum;
    delete o.maximum;
  }
  if (typeof o.minLength === "number" && typeof o.maxLength === "number" && o.minLength > o.maxLength) {
    delete o.minLength;
    delete o.maxLength;
  }

  for (const k of Object.keys(o)) {
    const v = o[k];
    if (SCHEMA_MAP.has(k)) {
      if (!isObj(v)) delete o[k];
      else for (const [pk, pv] of Object.entries(v)) typeof pv === "boolean" ? undefined : isObj(pv) ? sanitizeSchema(pv) : delete v[pk];
    } else if (SCHEMA_LIST.has(k)) {
      if (!Array.isArray(v) || v.length === 0) delete o[k];
      else {
        const kept = v.filter((x) => typeof x === "boolean" || isObj(x));
        if (kept.length) {
          kept.forEach((x) => sanitizeSchema(x));
          o[k] = kept;
        } else delete o[k];
      }
    } else if (SCHEMA_ONE.has(k)) {
      if (Array.isArray(v) && k === "items") {
        v.forEach((x) => sanitizeSchema(x));
        if (v.length === 0 || !v.every((x) => typeof x === "boolean" || isObj(x))) delete o[k];
      } else if (isObj(v)) sanitizeSchema(v);
      else if (typeof v !== "boolean") delete o[k];
    }
  }
  return node;
}
