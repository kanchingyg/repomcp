import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { JourneyError } from "./errors.js";

export type AddPlan = { name: string; args: string[]; envNames: string[] };
export type Harness = "claude" | "cursor" | "vscode" | "codex" | "json";
export const HARNESSES: Harness[] = ["claude", "cursor", "vscode", "codex", "json"];
const PKG = "@kanchingyg/repomcp";

/** Short server name from a target: repo name, directory name or spec host. */
export function nameFromTarget(canonical: string): string {
  let n: string;
  if (canonical.startsWith("github:")) n = canonical.split("/").pop() ?? "repo";
  else if (/^https?:\/\//.test(canonical)) n = new URL(canonical).hostname.replace(/^(www|api)\./, "").split(".")[0];
  else n = basename(canonical);
  return n.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
}

export function planAdd(canonical: string, passthrough: string[], auth: boolean, name?: string): AddPlan {
  return { name: name ?? nameFromTarget(canonical), args: ["-y", PKG, "serve", canonical, ...passthrough], envNames: auth ? ["REPOMCP_AUTH"] : [] };
}

const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** Entry for an mcpServers-style JSON file. Env values are placeholders, never secrets. */
export function jsonEntry(p: AddPlan, interp: (n: string) => string): Record<string, unknown> {
  return { command: "npx", args: p.args, ...(p.envNames.length ? { env: Object.fromEntries(p.envNames.map((n) => [n, interp(n)])) } : {}) };
}

export function snippet(h: Harness, p: AddPlan): string {
  const pretty = (o: unknown) => JSON.stringify(o, null, 2);
  switch (h) {
    case "claude":
      return `claude mcp add ${p.name} -- npx ${p.args.map(q).join(" ")}` + (p.envNames.length ? `\n# auth: export ${p.envNames.join(", ")} in the shell that starts claude, or use: repomcp add ... --write` : "");
    case "cursor":
      return pretty({ mcpServers: { [p.name]: jsonEntry(p, (n) => `\${env:${n}}`) } });
    case "vscode":
      return pretty({ servers: { [p.name]: { type: "stdio", ...jsonEntry(p, (n) => `\${env:${n}}`) } } });
    case "codex":
      return `codex mcp add ${p.name} -- npx ${p.args.map(q).join(" ")}\n# or in ~/.codex/config.toml:\n[mcp_servers.${p.name}]\ncommand = "npx"\nargs = ${JSON.stringify(p.args)}${p.envNames.length ? `\nenv_vars = ${JSON.stringify(p.envNames)}` : ""}`;
    case "json":
      return pretty({ mcpServers: { [p.name]: jsonEntry(p, (n) => `\${${n}}`) } });
  }
}

/** Merge the server into the project's MCP config file. Returns the file path. */
export function writeConfig(h: Harness, cwd: string, p: AddPlan): string {
  const spec: Record<string, { file: string; key: string; entry: Record<string, unknown> }> = {
    claude: { file: ".mcp.json", key: "mcpServers", entry: jsonEntry(p, (n) => `\${${n}}`) },
    cursor: { file: join(".cursor", "mcp.json"), key: "mcpServers", entry: jsonEntry(p, (n) => `\${env:${n}}`) },
    vscode: { file: join(".vscode", "mcp.json"), key: "servers", entry: { type: "stdio", ...jsonEntry(p, (n) => `\${env:${n}}`) } },
  };
  const s = spec[h];
  if (!s) throw new JourneyError(`--write supports claude, cursor and vscode; for ${h} copy the printed snippet.`, "bad_args");
  const file = join(cwd, s.file);
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      throw new JourneyError(`${s.file} is not valid JSON; not touching it.`, "bad_args");
    }
  }
  const servers = (doc[s.key] && typeof doc[s.key] === "object" ? doc[s.key] : {}) as Record<string, unknown>;
  doc[s.key] = { ...servers, [p.name]: s.entry };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return file;
}
