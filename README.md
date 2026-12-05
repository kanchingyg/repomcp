# repomcp

[![ci](https://github.com/kanchingyg/repomcp/actions/workflows/ci.yml/badge.svg)](https://github.com/kanchingyg/repomcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40kanchingyg%2Frepomcp/latest?label=npm)](https://www.npmjs.com/package/@kanchingyg/repomcp)
[![JSR](https://jsr.io/badges/@kanchingyg/repomcp)](https://jsr.io/@kanchingyg/repomcp)
[![JSR Score](https://jsr.io/badges/@kanchingyg/repomcp/score)](https://jsr.io/@kanchingyg/repomcp/score)
[![Runtime](https://img.shields.io/badge/runtime-Node_%7C_Bun_%7C_Deno-f9f1e1)](https://github.com/kanchingyg/repomcp)
[![license](https://img.shields.io/github/license/kanchingyg/repomcp)](https://github.com/kanchingyg/repomcp/blob/HEAD/LICENSE)

Universal repo-to-MCP bridge: introspect a repository, expose guarded MCP tools over stdio, generate multi-harness configs (Pi, OMP, Hermes, cc-switch, Claude Code, Kilo Code, Roo Code, Cursor, Cline, OpenCode), normalize embeddings for code indexers, and adapt tool-calling for Chinese providers and raw local checkpoints.

## Install

[Bun](https://bun.sh) / [npm](https://www.npmjs.com/package/@kanchingyg/repomcp):

```bash
bunx @kanchingyg/repomcp init --target all
npx @kanchingyg/repomcp init --target all

# or install in your project / globally
bun add -d @kanchingyg/repomcp
npm i -D @kanchingyg/repomcp
```

[JSR](https://jsr.io/@kanchingyg/repomcp):

```bash
bunx jsr add @kanchingyg/repomcp
npx jsr add @kanchingyg/repomcp
```

## Quick start

```bash
bunx @kanchingyg/repomcp init --target all
npx @kanchingyg/repomcp --mcp
npx @kanchingyg/repomcp embed --port 11435
```

## Architecture

```text
+--------+    +-------------+    +------------------+
|  repo  |--->| introspect  |--->| MCP tools (stdio)|
+--------+    +-------------+    +------------------+
     |                |                    |
     v                v                    v
+--------+    +-------------+    +------------------+
| harness|    | dirty-parser|    | embed normalizer |
| configs|    | checkpoints |    | (Kilo/Roo dims)  |
+--------+    +-------------+    +------------------+
     |                |                    |
     v                v                    v
 Pi OMP Hermes   Chinese providers    LanceDB/Qdrant
 Cursor Kilo     raw checkpoint EOS
```

## Flags

| Flag | Purpose |
| --- | --- |
| `--mcp` | Run stdio MCP server (stdout JSON-RPC guard enabled) for the current directory, or for the directory passed as the first argument |
| `--allow-write` | Enable mutating and exec tools (read-only by default) |
| `--dry-run` | Simulate mutating calls without side effects |
| `--tools curated\|all` | `curated` (default) lists a small ranked set; `all` lists every generated tool |
| `--max-tools N` | Cap on the curated default list (default 32, built-in tools always included) |
| `--base-url URL` | Send discovered API routes to this server. Without it API tools only return the request they would make |

## How tools are curated

Pointing repomcp at a large repo can generate thousands of tools (exported functions, API routes, scripts). Listing them all makes agents slower and less accurate, so repomcp classifies and ranks every tool (`src/curate.ts`) and lists only a small default set.

- **Capability class**: each tool is `read`, `search`, `navigate`, `mutate`, `exec`, `secret` (auth, session, OTP, token plumbing) or `internal` (test, e2e, scripts, generated output, `assert_`/`hash_` style helpers, duplicates, wildcard routes).
- **Strict by HTTP method**: `GET`/`HEAD`/`OPTIONS` routes are reads. `POST`, `PUT`, `PATCH` and `DELETE` routes are always `mutate`, whatever their name says. Delete routes are discovered like any other mutating route (they are not skipped); they are only callable with `--allow-write`.
- **Write gating**: `mutate`, `exec` and `secret` tools are not listed and cannot be called unless `--allow-write` is set, and `--dry-run` still blocks them.
- **Noise** is ranked last and left out of `search_tools` unless `include_noise` is set. Every tool stays reachable by exact name through `call_tool`.
- **Limits of the curation**: the rules are heuristics over names, paths and HTTP methods. Generated code tools, npm script tools and API tools (without `--base-url`) only return an execution or request plan; they do not run the function. Use `run_script`, `read_file` and `search_code` for real work.

The default list is the generic tools below, the documentation and data tools when the repo has them, and the top-ranked API routes, exported functions and README commands. On a 1,000+ tool monorepo the default list is around 30 tools. Use `search_tools` to find the rest.

## Programmatic API

The package exports the runtime from `repomcp`, `repomcp/bridge`, and `repomcp/runtime` (also available on JSR as `@kanchingyg/repomcp`): MCP server, harness generators, provider/checkpoint helpers, dirty tool-call parser, and embedding normalizer.

## MCP Tools Reference

Always available on any repo:

| Tool | Mutates | Description |
| --- | --- | --- |
| `repo_status` | `false` | Git branch and changes, last commit, language breakdown, package manager, runnable scripts, tool counts. |
| `list_tree` | `false` | List files and directories under a repo-relative path (depth and entry caps; skips `node_modules`, `.git`, build output). |
| `read_file` | `false` | Read a text file inside the repo. Size-capped, line ranges supported, refuses secret files (`.env`, keys) and binaries. |
| `search_code` | `false` | Literal or regex search over repo text files with `file:line` results and a match cap. |
| `run_script` | `true` | Run a `package.json` script, Makefile target or cargo `build`/`check`/`test`/`clippy`/`run`. Requires `--allow-write`; only names that exist in the chosen directory are accepted; `cwd` is contained to the repo. |
| `search_tools` | `false` | Find tools by keyword across the whole catalog, including ones not listed by default. |
| `describe_tool` | `false` | Schema, capability class and write gating of one tool. |
| `call_tool` | depends | Call any tool by name. The target tool's own gating, `--dry-run` and the loop breaker apply. |

Discovered per repo (listed only when they rank highly, always reachable through `call_tool`): `api_*` routes, `code_*` exported functions, `npm_script_*`/`make_*`/`just_*` scripts, `search_repo_docs`/`list_repo_symbols`/`read_symbol_source`, `db_schema`/`data_sample`/`csv_filter`, and `readme_*` tools.

### README-derived tools

repomcp parses `README.md` (and top-level `docs/*.md` guides such as getting-started or usage) for fenced shell blocks and inline commands, and surfaces each as a `readme_*` tool whose description carries the nearest comment or heading and the source line. Only provably read-only commands (`--help`, `--version`, `git status`, `ls`, ...) are non-mutating; everything else is `exec` and needs `--allow-write`. Commands that need a shell (pipes, `&&`, env prefixes) or placeholders such as `<name>` are never executed: calling them just echoes the documented command. Commands that duplicate a discovered package script are skipped.

## Editor and Agent Integration

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "repomcp": {
      "command": "npx",
      "args": ["-y", "@kanchingyg/repomcp", "--mcp"]
    }
  }
}
```

### Claude Code CLI

```bash
claude mcp add repomcp -- npx -y @kanchingyg/repomcp --mcp
```

### Programmatic Usage (JSR / TypeScript)

```ts
import * as bridge from "jsr:@kanchingyg/repomcp/bridge";
```

## Runtime Safety and Guardrails

- **Stdio frame isolation**: When `--mcp` is active, `hijackStdoutForMcp()` redirects accidental `console.log` calls to `stderr` so JSON-RPC 2.0 frames on `stdout` never corrupt.
- **Read-only by default**: Mutating tools (`mutates: true`) are blocked in `--dry-run` mode and require explicit `--allow-write` authorization. `call_tool` cannot bypass this.
- **Contained file access**: `list_tree`, `read_file`, `search_code` and `run_script` resolve paths under the repo root (symlinks included) and refuse anything that escapes it. Secret-looking files are never read or searched.
- **Loop breaker**: Repeated identical `(toolName, args)` invocations are hashed with SHA-256 and halted after 3 consecutive repeats to prevent runaway agent loops.
- **Context budget truncation**: Tool outputs are middle-truncated (`60%` head / `40%` tail) scaled to the probed local model `n_ctx` (Ollama `/api/show`, llama.cpp `/props`, vLLM `/v1/models`).
- **Secret redaction and path normalization**: AWS keys (`AKIA*`, `ASIA*`), bearer tokens, and `sk-*` keys are scrubbed before returning tool output, and Windows drive paths (`C:\...`) translate cleanly to `/mnt/c/...` when WSL mode is enabled.

## License

[MIT](./LICENSE)
