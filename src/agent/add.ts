import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { JourneyError } from "./errors.js";

/** One server entry: a local process (stdio) or a remote Streamable HTTP endpoint. */
export type AddPlan = { name: string; args: string[]; envNames: string[]; url?: string; token?: boolean };
export type Harness = "claude" | "cursor" | "vscode" | "codex" | "cline" | "kilocode" | "roo" | "opencode" | "qwen" | "gemini" | "windsurf" | "zed" | "dsh" | "json";
export const HARNESSES: Harness[] = ["claude", "cursor", "vscode", "codex", "cline", "kilocode", "roo", "opencode", "qwen", "gemini", "windsurf", "zed", "dsh", "json"];
const PKG = "@kanchingyg/repomcp";
export const TOKEN_ENV = "REPOMCP_TOKEN";

/** Short server name from a target: repo name, directory name or spec host. */
export function nameFromTarget(canonical: string): string {
  let n: string;
  if (canonical.startsWith("github:")) n = canonical.split("/").pop() ?? "repo";
  else if (/^https?:\/\//.test(canonical)) n = new URL(canonical).hostname.replace(/^(www|api)\./, "").split(".")[0];
  else n = basename(canonical);
  return n.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
}

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[?::1\]?)$/i;

export function planAdd(canonical: string, passthrough: string[], auth: boolean, name?: string): AddPlan {
  return { name: name ?? nameFromTarget(canonical), args: ["-y", PKG, "serve", canonical, ...passthrough], envNames: auth ? ["REPOMCP_AUTH"] : [] };
}

/** Remote entry for a repomcp served with --http somewhere. Sends the bearer token unless the host is loopback (or forced). */
export function planRemote(url: string, name: string | undefined, auth?: boolean): AddPlan {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new JourneyError(`--url must be a full URL like https://host:8787/mcp (got ${url}).`, "bad_args");
  }
  return { name: name ?? "repomcp", args: [], envNames: [], url, token: auth ?? !LOOPBACK.test(u.hostname) };
}

/** How each client spells "read this env var", or undefined if it cannot (then a visible placeholder is written). */
const INTERP: Partial<Record<Harness, (n: string) => string>> = {
  claude: (n) => `\${${n}}`,
  json: (n) => `\${${n}}`,
  cursor: (n) => `\${env:${n}}`,
  vscode: (n) => `\${env:${n}}`,
  windsurf: (n) => `\${env:${n}}`,
  kilocode: (n) => `{env:${n}}`,
  opencode: (n) => `{env:${n}}`,
  gemini: (n) => `$${n}`,
  qwen: (n) => `$${n}`,
};
const ref = (h: Harness, n: string) => (INTERP[h] ?? ((x: string) => `<${x}>`))(n);
const envObj = (h: Harness, p: AddPlan) => Object.fromEntries(p.envNames.map((n) => [n, ref(h, n)]));
// gemini and qwen document env expansion only for the `env` block, so headers get a placeholder there.
const bearer = (h: Harness) => ({ Authorization: `Bearer ${h === "gemini" || h === "qwen" ? `<${TOKEN_ENV}>` : ref(h, TOKEN_ENV)}` });

type Spec = { file: string; path: string[]; entry: (p: AddPlan) => Record<string, unknown> };
const stdio = (p: AddPlan, h: Harness, extra: Record<string, unknown> = {}) => ({ ...extra, command: "npx", args: p.args, ...(p.envNames.length ? { env: envObj(h, p) } : {}) });
const remote = (p: AddPlan, h: Harness, extra: Record<string, unknown>) => ({ ...extra, ...(p.token ? { headers: bearer(h) } : {}) });
const opencodeLike = (h: Harness) => (p: AddPlan): Record<string, unknown> =>
  p.url
    ? remote(p, h, { type: "remote", url: p.url, oauth: false })
    : { type: "local", command: ["npx", ...p.args], ...(p.envNames.length ? { environment: envObj(h, p) } : {}) };

/** Config-file format per harness (project scope when the client has one). Verified against each client's docs in 2026-12; see README. */
const SPECS: Record<Exclude<Harness, "codex" | "dsh">, Spec> = {
  claude: { file: ".mcp.json", path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "claude", { type: "http", url: p.url }) : stdio(p, "claude")) },
  cursor: { file: join(".cursor", "mcp.json"), path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "cursor", { url: p.url }) : stdio(p, "cursor")) },
  vscode: { file: join(".vscode", "mcp.json"), path: ["servers"], entry: (p) => (p.url ? remote(p, "vscode", { type: "http", url: p.url }) : stdio(p, "vscode", { type: "stdio" })) },
  cline: { file: "cline_mcp_settings.json", path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "cline", { type: "streamableHttp", url: p.url }) : stdio(p, "cline")) },
  roo: { file: join(".roo", "mcp.json"), path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "roo", { type: "streamable-http", url: p.url }) : stdio(p, "roo")) },
  kilocode: { file: "kilo.json", path: ["mcp"], entry: opencodeLike("kilocode") },
  opencode: { file: "opencode.json", path: ["mcp", "servers"], entry: opencodeLike("opencode") },
  qwen: { file: join(".qwen", "settings.json"), path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "qwen", { httpUrl: p.url }) : stdio(p, "qwen")) },
  gemini: { file: join(".gemini", "settings.json"), path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "gemini", { httpUrl: p.url }) : stdio(p, "gemini")) },
  windsurf: { file: "mcp_config.json", path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "windsurf", { serverUrl: p.url }) : stdio(p, "windsurf")) },
  zed: { file: "settings.json", path: ["context_servers"], entry: (p) => (p.url ? remote(p, "zed", { url: p.url }) : stdio(p, "zed")) },
  json: { file: "mcp.json", path: ["mcpServers"], entry: (p) => (p.url ? remote(p, "json", { type: "http", url: p.url }) : stdio(p, "json")) },
};

/** Clients with a project-level JSON file that `--write` can merge into. The others have only a global file or a non-JSON one. */
const WRITABLE = new Set<Harness>(["claude", "cursor", "vscode", "roo", "kilocode", "opencode", "qwen", "gemini"]);

/** Where a client keeps its global config, for the snippet comment. */
const GLOBAL: Partial<Record<Harness, string>> = {
  cline: "Cline: MCP Servers > Configure > Configure MCP Servers (cline_mcp_settings.json)",
  windsurf: "Windsurf: ~/.codeium/windsurf/mcp_config.json",
  zed: "Zed settings.json (zed: open settings file)",
};

const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
const pretty = (o: unknown) => JSON.stringify(o, null, 2);
const nest = (path: string[], leaf: unknown): unknown => path.reduceRight<unknown>((acc, k) => ({ [k]: acc }), leaf);

export function snippet(h: Harness, p: AddPlan): string {
  const tomlName = /^[\w-]+$/.test(p.name) ? p.name : JSON.stringify(p.name);
  switch (h) {
    case "claude":
      if (p.url) return `claude mcp add --transport http ${p.name} ${q(p.url)}${p.token ? ` --header "Authorization: Bearer $${TOKEN_ENV}"` : ""}`;
      return `claude mcp add ${p.name} -- npx ${p.args.map(q).join(" ")}` + (p.envNames.length ? `\n# auth: export ${p.envNames.join(", ")} in the shell that starts claude, or use: repomcp add ... --write` : "");
    case "codex":
      return p.url
        ? `# ~/.codex/config.toml (export ${TOKEN_ENV} before starting codex)\n[mcp_servers.${tomlName}]\nurl = ${JSON.stringify(p.url)}${p.token ? `\nbearer_token_env_var = "${TOKEN_ENV}"` : ""}`
        : `codex mcp add ${p.name} -- npx ${p.args.map(q).join(" ")}\n# or in ~/.codex/config.toml:\n[mcp_servers.${tomlName}]\ncommand = "npx"\nargs = ${JSON.stringify(p.args)}${p.envNames.length ? `\nenv_vars = ${JSON.stringify(p.envNames)}` : ""}`;
    case "gemini":
    case "qwen": {
      const cli = p.url
        ? `${h} mcp add --transport http ${p.name} ${q(p.url)}${p.token ? ` -H "Authorization: Bearer $${TOKEN_ENV}"` : ""}`
        : `${h} mcp add ${p.envNames.map((n) => `-e ${n}=$${n} `).join("")}${p.name} npx ${p.args.map(q).join(" ")}`;
      return `${cli}\n# or in ${SPECS[h].file}:\n${pretty(nest(SPECS[h].path, { [p.name]: SPECS[h].entry(p) }))}`;
    }
    case "dsh": {
      const cfg = p.url
        ? `    transport: streamable-http\n    url: ${p.url}${p.token ? `\n    headers:\n      Authorization: !!js '\`Bearer \${process.env.${TOKEN_ENV}}\`'` : ""}`
        : `    transport: stdio\n    command: npx\n    args: ${JSON.stringify(p.args).replace(/"/g, "'")}${p.envNames.length ? `\n    env:\n${p.envNames.map((n) => `      ${n}: !!js process.env.${n}`).join("\n")}` : ""}`;
      return `# add to your dsh profile patch (see the dsh-mcp-client README)\n- id: mcp-${p.name}\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: ${p.name}\n${cfg}`;
    }
    default: {
      const s = SPECS[h];
      return (GLOBAL[h] ? `// ${GLOBAL[h]}\n` : "") + pretty(nest(s.path, { [p.name]: s.entry(p) }));
    }
  }
}

/** Merge the server into the project's MCP config file. Returns the file path. */
export function writeConfig(h: Harness, cwd: string, p: AddPlan): string {
  if (!WRITABLE.has(h)) throw new JourneyError(`--write supports ${[...WRITABLE].join(", ")}; for ${h} copy the printed snippet.`, "bad_args");
  const s = SPECS[h as keyof typeof SPECS];
  const file = join(cwd, s.file);
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      throw new JourneyError(`${s.file} is not valid JSON; not touching it.`, "bad_args");
    }
  }
  let node = doc;
  for (const k of s.path) {
    const next = node[k] && typeof node[k] === "object" ? (node[k] as Record<string, unknown>) : {};
    node[k] = next;
    node = next;
  }
  node[p.name] = s.entry(p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return file;
}
