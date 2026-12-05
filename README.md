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
repomcp add <target> [--for <client>|all] [--write]    config for a local (stdio) server
repomcp add --url https://host/mcp [--for <client>]      config for a repomcp served over HTTP
repomcp serve <target>                    stdio MCP server (same as: repomcp <target> --mcp)
repomcp serve <target> --http             Streamable HTTP server at /mcp (see Remote use)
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

`repomcp add <target> --for <client>` prints the config; `--write` merges it into the project file where the client has one. `<client>` is one of:

| Client | `--for` | File | `--write` |
|---|---|---|---|
| Claude Code | `claude` | `.mcp.json` / `claude mcp add` | yes |
| Cursor | `cursor` | `.cursor/mcp.json` | yes |
| VS Code (Copilot) | `vscode` | `.vscode/mcp.json` | yes |
| Codex | `codex` | `~/.codex/config.toml` / `codex mcp add` | print only |
| Cline | `cline` | `cline_mcp_settings.json` (global) | print only |
| Kilo Code | `kilocode` | `kilo.json` | yes |
| Roo Code | `roo` | `.roo/mcp.json` | yes |
| OpenCode | `opencode` | `opencode.json` (`mcp.servers`) | yes |
| Qwen Code | `qwen` | `.qwen/settings.json` / `qwen mcp add` | yes |
| Gemini CLI | `gemini` | `.gemini/settings.json` / `gemini mcp add` | yes |
| Windsurf | `windsurf` | `~/.codeium/windsurf/mcp_config.json` | print only |
| Zed | `zed` | settings.json `context_servers` | print only |
| DeepSeek Harness (`dsh`) | `dsh` | profile patch YAML | print only |
| anything else | `json` | generic `mcpServers` | print only |

Formats were checked against each client's docs in Dec 2026, except Cursor (its docs moved and could not be fetched), Windsurf (docs moved to Devin; `serverUrl` and the global path are from memory) and the `{env:X}` syntax for Kilo Code. VS Code's `.vscode/mcp.json` is marked deprecated in its docs for a 2027 removal. claude.ai and ChatGPT custom connectors take a public https URL: use the remote setup below.

```bash
claude mcp add petstore -- npx -y @kanchingyg/repomcp serve github:swagger-api/swagger-petstore
```

Secrets are never written. Config files get env references (`${REPOMCP_AUTH}`, `${env:REPOMCP_AUTH}`, `{env:...}`) or a visible `<PLACEHOLDER>` for clients that cannot expand variables; set the value yourself. The server tells the agent what the tools are for (MCP `instructions`), hides state-changing tools until you pass `--allow-write`, and with more than 60 tools lists a few plus `search_tools`, `describe_tool`, `call_tool`. Logs go to stderr only.

## Small context windows

Some models take only about 8k tokens of prompt. `--budget 8000` (or `REPOMCP_BUDGET=8000`) makes the server pick the richest listing whose `tools/list` plus instructions fit, estimated at 3.5 characters per token:

1. everything as usual;
2. **terse**: every tool, one short sentence, argument types only (`describe_tool` gives the full schema);
3. **top**: the simplest N tools plus `search_tools`, `describe_tool`, `call_tool`;
4. **meta**: only those three.

Every tool stays callable by name through `call_tool`, write tools stay hidden without `--allow-write`, and the instructions say which tier you got. Reply truncation shrinks with the budget (at most half of it). The budget is a flag, so it goes into the client config: `repomcp add <target> --budget 8000 --for cursor`. MCP's handshake carries no model identity, so nothing is guessed from the client name.

## Remote use (self-host)

repomcp is open source and has no hosted service. To use it from another machine, run it on a box you own, or on your own cloud account, and point the client at its URL.

```bash
# on the box (Node 18+)
REPOMCP_TOKEN=$(openssl rand -hex 32) npx @kanchingyg/repomcp serve owner/repo --http --host 0.0.0.0 --port 8787
# or leave the token out: one is generated and printed to stderr once

# on the client
export REPOMCP_TOKEN=...   # the same token
claude mcp add --transport http repo http://BOX:8787/mcp --header "Authorization: Bearer $REPOMCP_TOKEN"
npx @kanchingyg/repomcp add --url http://BOX:8787/mcp --for cursor     # any client above
```

- Streamable HTTP, one endpoint (`/mcp`, POST only), JSON replies. It speaks the 2026-07-28 revision (stateless, per-request `_meta`, `server/discover`) and the older `initialize` handshake (2025-11-25 down to 2024-11-05) on the same URL, with no sessions.
- Binds `127.0.0.1` by default. Any other `--host` requires a bearer token (`--token`, `REPOMCP_TOKEN`, or generated). Tokens are compared in constant time.
- Browser `Origin` headers are rejected unless same-host (or loopback for a loopback bind; more with `--allow-origin`). Bodies over 1 MB get 413; requests time out after 60 s.
- It is plain HTTP. For anything past a trusted LAN put TLS in front: a reverse proxy, or `cloudflared tunnel --url http://localhost:8787` (claude.ai and ChatGPT connectors need a public https URL; they cannot send a static bearer token everywhere, so check your plan's connector options).
- Docker: `docker run -p 8787:8787 -e REPOMCP_TOKEN=... node:22 npx -y @kanchingyg/repomcp serve owner/repo --http --host 0.0.0.0`.
- A Cloudflare Worker entry was evaluated and skipped: the spec loader, the HTTP layer and the SSRF guard are Node-based (`node:fs`, `node:http`, `node:dns`), so a Worker needs a web-standard rewrite of all three, and CLI surfaces cannot run there. Deploy it on a VM, container or any Node host, or put it behind a Cloudflare Tunnel.

## Outbound safety

Every API call a served tool makes goes through one guarded fetch:

- It can only reach the API's own origin; a spec path such as `@evil.test/x` or `..` cannot change the host.
- Private, loopback, link-local and cloud-metadata addresses are refused (also after DNS lookup and on redirects) unless you pass `--allow-private`, or name the API yourself with `--base-url` / `REPOMCP_BASE_URL`.
- `REPOMCP_AUTH`, `REPOMCP_HEADERS` and `Authorization` are sent only when you named the API with `--base-url` (or `--trust-spec-servers`), and never on a redirect to another origin. Redirects are followed by hand (max 5, no https to http, no cross-origin POST).
- Responses are cut at 5 MB; tool output is redacted for key/token/password fields and for the exact values of secrets in the environment.

## Choosing and safety flags

| Flag | Meaning |
|---|---|
| `--surface openapi\|cli\|routes` | force which interface to serve (default: spec, then CLI, then scanned routes) |
| `--spec <file>` | serve one spec file of a monorepo (`inspect` lists `specFiles`) |
| `--path <subdir>` | look in a subdirectory only |
| `--base-url <url>` | API server when the spec has none (or `REPOMCP_BASE_URL`) |
| `--include` / `--exclude 'glob,glob'` | filter tools by name |
| `--budget <tokens>` | context budget for `tools/list` + instructions (or `REPOMCP_BUDGET`); see below |
| `--allow-write` / `--dry-run` | expose state-changing tools / do not execute them |
| `--install` | install a declared CLI that is not on PATH (uv, npm, cargo, go). This runs the repo's own build code: trusted repos only |
| `--allow-private` / `--trust-spec-servers` | let calls reach private addresses / send credentials to the host the spec names |
| `--http [--port N] [--host H] [--token T] [--allow-origin O]` | serve over HTTP (see Remote use) |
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
- Verdicts are precision-first. Each surface found (spec, declared CLI, a repo's own MCP server, scanned routes) is scored from evidence: where the spec lives (test/example/fixture dirs never lead), whether the command is named like the project, what the README says the project is (CLI, API, framework, tutorial, app), GUI signals. The top one is served only when it is strong and clearly ahead; otherwise `inspect` answers `fit: ambiguous` with the ranked candidates and the flags that pick each (`--spec`, `--path`, `--surface`). A declared CLI that is not built, or whose build failed, is reported as not a fit with the cause in the hints, never as a fit with 0 tools.
- Remote targets are cached in the OS temp dir; no OAuth flows; a spec URL must be public https.

MIT.
