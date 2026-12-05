import type { RepomcpTool } from "../types.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Shrink a value for an LLM: cut long strings and arrays, say how much was cut. */
export function summarize(v: unknown, o = { arr: 8, str: 400 }): { value: unknown; cut: boolean } {
  let cut = false;
  const walk = (x: unknown): unknown => {
    if (typeof x === "string" && x.length > o.str) {
      cut = true;
      return `${x.slice(0, o.str)}...(+${x.length - o.str} chars)`;
    }
    if (Array.isArray(x)) {
      if (x.length > o.arr) cut = true;
      const head = x.slice(0, o.arr).map(walk);
      return x.length > o.arr ? [...head, `...(+${x.length - o.arr} more of ${x.length})`] : head;
    }
    if (isObj(x)) return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    return x;
  };
  return { value: walk(v), cut };
}

export function signature(t: RepomcpTool): string {
  const props = Object.keys(t.inputSchema.properties ?? {});
  const req = new Set(t.inputSchema.required ?? []);
  return `${t.name}(${props.map((p) => (req.has(p) ? p : `${p}?`)).join(", ")})`;
}

const firstSentence = (s: string) => (s.split(/(?<=[.!?])\s/)[0] ?? s).slice(0, 100);

/** One line per tool: r|w, signature, short description. */
export function toolLine(t: RepomcpTool): string {
  return `${t.mutates ? "w" : "r"} ${signature(t)}  ${firstSentence(t.description)}`;
}

export function describeTool(t: RepomcpTool): string {
  const req = new Set(t.inputSchema.required ?? []);
  const args = Object.entries(t.inputSchema.properties ?? {}).map(([k, p]) => {
    const type = Array.isArray(p.type) ? p.type.join("|") : (p.type ?? "any");
    return `  ${k}${req.has(k) ? "" : "?"}: ${type}${p.description ? ` - ${p.description}` : ""}`;
  });
  return [`${t.mutates ? "w" : "r"} ${signature(t)}`, t.description, args.length ? "args:" : "args: none", ...args].join("\n");
}
