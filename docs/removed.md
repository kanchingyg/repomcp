# Removed legacy code

Last commit that still had the legacy pipeline: `c781ae1`. Bring anything back with `git show c781ae1:<path>`.

Harvest result: nothing was ported as is. The route patterns, comment stripping and file-route handling that were worth keeping already live in `src/surface/route-scan.ts`; the help parser lives on in `src/adapters/cli-crawler.ts`. The old GraphQL discovery built invalid queries (`query { field }` with no selection or arguments) and was not carried over.

| Path | What it did |
|---|---|
| `src/curate.ts` | Classified tools (read/search/exec/secret) and picked a default subset |
| `src/catalog.ts` | Built the curated catalog and meta-tools for the old pipeline |
| `src/builtin-tools.ts` | Built-in read_file/search/git/run tools over any repo |
| `src/readme-tools.ts` | Turned commands documented in the README into tools |
| `src/exec.ts` | Spawn helper for the built-in tools |
| `src/adapters/index.ts` | Ran all adapters and merged their tools (`discoverRepoAdapters`) |
| `src/adapters/api-routes.ts` | Old route scan plus OpenAPI-lite, naive GraphQL and wrangler binding tools |
| `src/adapters/task-runners.ts` | package.json scripts, Makefile, justfile as tools |
| `src/adapters/data-sources.ts` | SQLite/CSV/JSON files as query tools |
| `src/adapters/polyglot-code.ts` | Regex symbol extraction for ts/js/py/go/rust/sh functions |
| `src/adapters/docs-bm25.ts` | BM25 search over repo docs |
| `test/repomcp.test.ts`, `test/curate.test.ts`, `test/builtin-catalog.test.ts`, `test/readme-tools.test.ts` | Tests for the above (bridge tests moved to `test/bridge.test.ts`) |
| CLI: `--legacy`, `init`, `embed`, `wrap`, `--tools`, `--max-tools` | Entry points of the old pipeline |

Still present only because `src/bridge.ts` re-exports them (remove together with those exports): `src/harnesses.ts` (harness config files), `src/dirty-parser.ts` (tool-call parsing for weak models), `src/providers.ts` (provider request shims), `src/checkpoints.ts` (context guard, model probes), `src/introspect.ts` (export scan; `introspectRepoFull` is now a stub).
