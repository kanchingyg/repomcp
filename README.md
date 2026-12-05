# repomcp

Point it at a repo. It finds the repo's machine interface (OpenAPI spec, CLI, HTTP routes) and turns it into tools for an AI agent. Tools are generated per repo, never a fixed kit.

Made for agents (Claude Code, Cursor, Codex) on cloud boxes first, humans second. If a repo has no machine interface (a GUI app, a plain library), repomcp says so and exits 2.

## Quick start

```bash
npx @kanchingyg/repomcp github:swagger-api/swagger-petstore          # 1. is it a fit? what tools?
npx @kanchingyg/repomcp call github:swagger-api/swagger-petstore find_pets_by_status '{"status":"sold"}'   # 2. try one
npx @kanchingyg/repomcp add github:swagger-api/swagger-petstore --write   # 3. add it to this project's .mcp.json
```

`<target>` is a local path, `github:owner/repo` (or `owner/repo`), or an https URL to an OpenAPI spec.

## Commands

```
repomcp inspect <target>                  verdict: fit, surface, tool count, auth, hints
repomcp tools <target>                    one line per tool:  r|w name(args)  summary
repomcp describe <target> <tool>          arguments of one tool
repomcp call <target> <tool> ['{json}']   run a tool
repomcp add <target> [--for claude|cursor|vscode|codex|json|all] [--write]
repomcp serve <target>                    stdio MCP server (same as: repomcp <target> --mcp)
```

Output is terse text meant for an LLM. Long arrays and strings are cut and say how much. `--json` gives the full JSON, `--raw` (call) the untouched response body. With --json or --raw, output over 200000 chars goes to a temp file (`--max-chars N`, 0 = no limit).

```
$ repomcp tools github:swagger-api/swagger-petstore
w add_pet(body)  Add a new pet to the store (POST /pet, needs auth)
r find_pets_by_status(status)  Finds Pets by status (GET /pet/findByStatus, needs auth)
r get_pet_by_id(petId)  Find pet by ID (GET /pet/{petId}, needs auth)
...
$ repomcp describe github:swagger-api/swagger-petstore find_pets_by_status
r find_pets_by_status(status)
Finds Pets by status (GET /pet/findByStatus, needs auth)
args:
  status: string - Status values that need to be considered for filter
```

## Add to an agent

`repomcp add <target>` prints the config for your harness; `--write` merges it into the project file (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`). For Codex it prints `codex mcp add ...` and a `config.toml` block.

```bash
claude mcp add petstore -- npx -y @kanchingyg/repomcp serve github:swagger-api/swagger-petstore
```

Secrets are never written. Config files get placeholders such as `${REPOMCP_AUTH}`; export the value in the shell that starts the agent. The server tells the agent what the tools are for (MCP `instructions`), hides state-changing tools until you pass `--allow-write`, and with more than 60 tools lists a few plus `search_tools`, `describe_tool`, `call_tool`. Logs go to stderr only.

## Choosing and safety flags

| Flag | Meaning |
|---|---|
| `--surface openapi\|cli\|routes` | force which interface to serve (default: spec, then CLI, then scanned routes) |
| `--spec <file>` | serve one spec file of a monorepo (`inspect` lists `specFiles`) |
| `--path <subdir>` | look in a subdirectory only |
| `--base-url <url>` | API server when the spec has none (or `REPOMCP_BASE_URL`) |
| `--include` / `--exclude 'glob,glob'` | filter tools by name |
| `--allow-write` / `--dry-run` | expose state-changing tools / do not execute them |
| `--install` | install a declared CLI that is not on PATH (uv, npm, cargo, go) |
| `--refresh` | re-fetch a cached remote target |

Auth: `REPOMCP_AUTH` (or `REPOMCP_AUTH_<SCHEME>`), extra headers `REPOMCP_HEADERS='{"X-Key":"v"}'`. Private or rate-limited GitHub: set `GITHUB_TOKEN`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | error (bad target, network, GitHub not found or rate limited, HTML instead of a spec, bad arguments, upstream error such as HTTP 4xx/5xx) |
| 2 | nothing to serve: not a fit, empty repo, or no such tool (suggestions printed) |
| 3 | tool changes state and `--allow-write` was not passed |

With `--json`, errors are also printed on stdout as `{"ok":false,"error":{"code","message","hint","exit"}}`.

## Limits

- Routes found by scanning code have no schemas; prefer a spec.
- GUI apps and plain libraries are "not a fit". Libraries are not served yet.
- Remote targets are cached in the OS temp dir; no OAuth flows; a spec URL must be public https.
- `--legacy` (and `init`, `embed`, `wrap`) keep the old pipeline: all-adapter discovery, harness files, embedding normalizer and model adapters. Kept for now, not the focus.

MIT.
