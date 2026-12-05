---
name: repomcp
description: Use any GitHub repo, local repo or OpenAPI spec URL as tools. Run repomcp to check whether a repo has an API/CLI/spec, list its tools, call them, or add them to your MCP config. Use when asked to "use this repo's API", "turn this repo into MCP", or to try an API from a repo.
---

# repomcp

Turns a repo's machine interface into tools: OpenAPI spec, CLI, a lone script with --help, Makefile/justfile/npm-script tasks, HTTP routes. Meant for small, niche repos that have no MCP; repos that already are an MCP server are reported, not wrapped. Target = local path, `github:owner/repo`, or https URL of an OpenAPI spec.

## Steps

1. `npx -y @kanchingyg/repomcp inspect <target>`
   Exit 0 = servable. Exit 2 = not a fit (GUI app, library, empty); read the "would fit" line and stop, do not force it.
   `kind: already-mcp` (exit 2) = the repo is an MCP server, or its README points to one. Do not wrap it: paste the `Use it directly:` line from the hints into the client config.
   `fit: ambiguous` (also exit 2) = several surfaces fit about equally; `inspect` prints a `choose:` line per candidate with the exact flags (`--spec <file>`, `--path <dir>`, `--surface ...`). Pick the one that matches the user's goal and rerun with those flags; ask the user if unsure.
2. `npx -y @kanchingyg/repomcp tools <target>` lists `r|w name(args)  summary`. `describe <target> <tool>` shows arguments.
3. Try a read tool without installing anything: `npx -y @kanchingyg/repomcp call <target> <tool> '{"arg":"v"}'`.
4. To keep the tools for the session: `npx -y @kanchingyg/repomcp add <target> --for claude` and run the printed command, or `--write` to merge into the project's MCP config. Restart the agent to load it.

## Rules

- Writes (`w` tools) are blocked (exit 3) until the user agrees and you pass `--allow-write`. Never add it on your own.
- Credentials come from env: `REPOMCP_AUTH` or `REPOMCP_AUTH_<SCHEME>`. 401/403 prints a hint. Never put secrets in config files or commands; ask the user to export them.
- Output is summarized (long arrays cut). Use `--raw` for the full body, `--json` for the envelope.
- Monorepo with several specs: `inspect` prints `specs:`; choose with `--spec <file>` or `--path <dir>`. Several surfaces: `--surface openapi|cli|routes`.
- Inspecting never runs repo code: options are read from source (argparse, click, commander, cobra, clap, shell usage). Code runs only on a tool call. `--install` is only for real builds or scripts whose options can't be read statically (it runs the repo's code): only on repos the user trusts. Slow CLIs: inspection stops after 10 s with a partial result (`--inspect-budget <ms>`).
- Private repo or GitHub rate limit: set `GITHUB_TOKEN`, or clone and pass the path.
- Unknown tool: exit 2 with close names. Exit 1 on errors or upstream HTTP failures.
