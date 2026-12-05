# repomcp

Turn a small repo that has no MCP into MCP tools for an AI agent. Point it at the repo, it finds what can be run (a script, a CLI, a Makefile, an OpenAPI spec, HTTP routes) and generates the tools. Tools are made per repo, never a fixed kit.

It is for the long tail: "an MCP that checks if my Steam download is done", "an MCP for this GitHub repo", a 40-line Python script with argparse, a justfile with `deploy` and `status`, a one-file Flask utility. Single-purpose, dumb, useful.

It is not for:

- **Repos that already are an MCP server** (or whose README points to one). `inspect` answers `kind: already-mcp` and prints the line to paste into your client (`npx -y pkg`, `uvx pkg`, or the remote URL). It does not wrap them. Force it with `--surface mcp` if you really want it served through repomcp.
- **GUI apps and plain libraries.** There is nothing to call; it says so and exits 2.

Made for agents (Claude Code, Cursor, Codex) on cloud boxes first, humans second.

## Quick start

```bash
npx @kanchingyg/repomcp github:swagger-api/swagger-petstore          # 1. is it a fit? what tools?
npx @kanchingyg/repomcp call github:swagger-api/swagger-petstore find_pets_by_status '{"status":"sold"}'   # 2. try one
npx @kanchingyg/repomcp add github:swagger-api/swagger-petstore --write   # 3. add it to this project's .mcp.json
```

`<target>` is a local path, `github:owner/repo` (or `owner/repo`), or an https URL to an OpenAPI spec.

## What it finds

In order of evidence (each candidate is scored; the winner is served only when it is clearly ahead, otherwise `inspect` says `fit: ambiguous` and lists the flags that pick each):

| Surface | Looks like | Tools |
|---|---|---|
| OpenAPI spec | `openapi.json/yaml` outside test dirs | one per operation |
| Declared CLI | `bin` in package.json, `[project.scripts]`, Cargo/Go mains, C builds | one per command (options read from the source, or `--help` crawled once the command is installed). A repo that declares up to three commands serves all of them (`cli_<bin>_<command>`) |
| Single script | a `.py` with argparse/optparse/click/typer/docopt, a `.js` with commander/yargs/`parseArgs`, a `.sh` with getopts, `case "$1"` or a usage block | its options |
| Script collection | several such scripts (also in subfolders) and no package manifest | each script is its own tool (`cli_<script>`), so a repo of small scripts is not one weak guess |
| Task runner | `Makefile`, `justfile`, `package.json` scripts | one per task (`make_deploy`, `npm_status`); chores like build/test/lint are left out |
| HTTP routes | Express/Hono/Fastify, Flask/FastAPI, Go routers, Next/Astro/SvelteKit, Rocket/Actix | one per route (no schemas) |

**Inspecting never runs repo code unless you pass `--install`.** `inspect`, `tools`, `describe` and `add` read a script's or a CLI's options from its source text and execute nothing:

| Language | Read from |
|---|---|
| Python | the syntax tree (`python3 -I`, `ast.parse` only, the file is never imported): argparse (subparsers, groups, parents), optparse, click (groups, options, arguments), typer (`run`, commands, `Annotated`), docopt docstrings |
| JavaScript | commander, yargs, `util.parseArgs` call sites |
| Go | `flag`/`pflag` calls and cobra commands (`Use`, `Short`, `Flags()`, `AddCommand`) |
| Rust | clap derive (`Parser`, `Args`, `Subcommand`, `ValueEnum`, doc comments) |
| Shell | `getopts`, `case "$1"` options and subcommands, usage heredocs/echo, `#$1 : ...` header comments |

The one thing that runs code is `tools/call` (and `repomcp call`), and only the script or command the agent named, with the arguments it gave. A compiled or packaged CLI that is not installed is listed from its sources; calling it says it is missing, and `--install` (uv, npm, cargo, go: the repo's own build code, trusted repos only) builds it. When the options cannot be read from the source (a hand-rolled `sys.argv` menu, a wrapper that forwards to another program), the script waits for `--install`, which runs `<script> --help` once. Tasks that do not read as read-only (`deploy`, `backup`) stay hidden until `--allow-write`.

**README examples are read as data too.** The commands in the README's code blocks (`python check.py --path ~/Downloads`, `mytool status foo`) are split like a shell would, matched to a tool by its name and mapped onto its options. A line that uses an option the tool does not have, or is usage syntax (`<file>`, `[options]`), is dropped. Up to two per tool end its description as `(example: check.py --path ~/Downloads)` and travel as `inputSchema.examples`, so an agent calls it right the first time. Options a parent command declares before its subcommands (argparse parents, click group options, commander/clap program options, cobra persistent flags) are on every subcommand tool and are passed before the subcommand word.

**Arguments read by hand** (`sys.argv[1]`, `process.argv[2]`, `$1`): when the script prints its own `usage: prog <host> <port> [timeout]` the tool gets those positionals; otherwise, and only when the README shows how to call it, it takes one free `args` array. **Interactive menus** (`input()`, readline, `read -p`, a Rich/inquirer prompt) with no option parser are `fit: no` with the cause `Interactive`: they are not installed or run, and every call runs with stdin closed and a timeout anyway.

## Example: a 20-line script becomes a tool

`examples/download_done.py` checks whether a download folder stopped growing (argparse, standard library only). No `--install`: its options are read from the source and the script does not run until a tool call.

```
$ repomcp inspect examples
fit: yes  kind: cli  Single script (download_done.py) with 1 commands.
$ repomcp tools examples
r cli_download_done(wait?, folder)  Report whether a download folder stopped growing
$ repomcp add examples --for claude
claude mcp add examples -- npx -y @kanchingyg/repomcp serve /path/to/examples
```

The agent then sees `cli_download_done` and calls it like any tool (tested through a stdio session):

```
> tools/call cli_download_done {"folder": "/tmp/dl", "wait": 1}
< still downloading (3 -> 11 bytes)      (or: done (3 -> 3 bytes))
```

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
| `--surface openapi\|cli\|routes\|mcp` | force which interface to serve; `mcp` serves a repo that already is an MCP server |
| `--spec <file>` | serve one spec file of a monorepo (`inspect` lists `specFiles`) |
| `--path <subdir>` | look in a subdirectory only |
| `--base-url <url>` | API server when the spec has none (or `REPOMCP_BASE_URL`) |
| `--include` / `--exclude 'glob,glob'` | filter tools by name |
| `--budget <tokens>` | context budget for `tools/list` + instructions (or `REPOMCP_BUDGET`); see below |
| `--allow-write` / `--dry-run` | expose state-changing tools / do not execute them |
| `--inspect-budget <ms>` | stop probing the repo after this long (default 10000, `0` = no limit, or `REPOMCP_INSPECT_BUDGET_MS`); the result says it is partial |
| `--install` | build and install a declared CLI that is not on PATH (uv, npm, cargo, go), and run a script's `--help` when its options cannot be read from the source. This runs the repo's own code: trusted repos only. Not needed for scripts and CLIs whose options can be read statically |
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

- It guesses. Routes found by scanning code have no schemas; prefer a spec. Rust attribute routes (Rocket/Actix) come without their mount prefix.
- GUI apps, TUI apps and plain libraries are "not a fit"; so are repos that already are an MCP server (`already-mcp`, with the command to use). A product that only has an MCP mode (an API server, an MCP-to-OpenAPI proxy) is judged by its real purpose.
- Static reading is a guess too: options built at run time (loops that register flags, plugins, wrappers that forward `--help`), argparse parents imported from another file and hand-parsed `sys.argv` are missed, and the script then waits for `--install`. Global options placed before a subcommand are not offered on the subcommand tools. A script collection also lists runnable scripts that have no option parser as a tool with free `args`. Crawled CLIs (after `--install`) are cut off after 10 s (`--inspect-budget`); a CLI that needs a toolchain this machine lacks (Zig, a browser, a database) and was asked to install is reported as not a fit with the cause in the hints, never as a fit with 0 tools.
- Verdicts are precision-first: each surface is scored from evidence and the winner is served only when it is clearly ahead; otherwise `fit: ambiguous` lists the candidates and the flags that pick each.
- Remote targets are cached in the OS temp dir; no OAuth flows; a spec URL must be public https.

### How well it works

Final numbers (`bench/README.md` has every set, the labels, and what was tuned on). Only the first run of a set that had never been looked at says how it generalizes:

| Set | Repos | Verdict | Tool-list sanity | Smoke | Status |
|---|---|---|---|---|---|
| tuning | 30 | 97% | 100% | 100% | tuned on |
| holdout | 11 | 100% | 100% | 100% | seen |
| fresh / fresh2 / fresh3 | 10 / 20 / 25 | 90% / 95% / 88% | 86% / 71% / 100% | 86% / 86% / 88% | tuned on (fresh3 first run: 72% / 60% / 60%) |
| niche / niche2 / niche3 | 10 each | 100% / 90% / 100% | 100% each | 60% / 67% / 75% | tuned on (first runs: niche2 80 / 86 / 57, niche3 70 / 50 / 50) |
| **niche4** | 10 | **80%** | 67% | 33% | **unseen, run once** |

Expect a miss on roughly one unfamiliar tiny repo in four to five (unseen tiny sets: 80%, 70%, 80% verdict), and on more for the tool list and smoke call: a fit repo that is missed counts against both, and a CLI that only writes has no read-only call to try. Known gap: a Go `main` directly in `cmd/` (no subfolder) is not found as a declared command. `inspect` and `tools` are cheap, so look before you `add`.

MIT.
