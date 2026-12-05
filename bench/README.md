# Benchmarks

`node bench/eval.mjs` scores the owner's own repos (see the header of `eval.mjs`).

## External benchmark

```
node bench/eval.mjs --external                 # the 30 tuning repos
HOLDOUT=1 node bench/eval.mjs --external       # 11 repos that were never looked at while fixing (first round)
FRESH=1 node bench/eval.mjs --external         # 10 repos added after round 3, labelled before the first run, tuned on after one look (fresh1)
FRESH2=1 node bench/eval.mjs --external        # 20 repos picked by bench/fresh2-select.sh (a fixed written rule), labelled before the first run, run once
FRESH3=1 node bench/eval.mjs --external        # 25 repos picked by bench/fresh3-select.sh, same discipline
NICHE=1 / NICHE2=1 node bench/eval.mjs --external   # 10 tiny repos each (niche-select.sh / niche2-select.sh); both are SEEN now (tuned on, `seen: true` in corpus.json)
NICHE3=1 node bench/eval.mjs --external        # 10 tiny repos picked by niche3-select.sh (rule committed first), labelled before the first run, run once
node bench/verdicts.mjs [group|name ...]       # verdict-only pass (no install, no smoke) for calibrating ranks

node bench/eval.mjs --external petstore black  # some by name
OUT=/path/base node bench/eval.mjs --external  # also writes base.json and base.md
```

`corpus.json` pins every repo by commit (shallow fetch into `BENCH_CACHE`, default `/tmp/repomcp-bench-cache`; monorepo entries with a `path` use a blobless sparse checkout). Each entry carries a hand-written expectation: kind, fit, an allowed tool-count band, and one read-only smoke call. The expectations come from the repo's documentation, never from repomcp's output. Groups: `tuning` (30), `holdout` (11, round 1), `fresh` (10, added in round 3 after the labels were written, run once, never tuned on). Mix (tuning set): 7 OpenAPI repos, 3 route-only servers, 5 repos with their own MCP server, 10 CLIs (python, node, rust, go), 3 libraries and 2 GUI apps as negative controls; plus an 11-repo holdout.

Per repo, no LLM judge:

1. **Verdict**: `fit` equals the label, and for a fit repo `kind` equals the label. `fit: "ambiguous"` (several surfaces score within a small margin, nothing is served) counts as correct only when the label is a fit repo and its surface is among the top 3 candidates (`kind` of the candidate, and the label's optional `surface` regex against the candidate's source/flags). The **ambiguous rate** is reported separately and must stay under 20% of repos; ambiguous repos leave the sanity and smoke denominators because nothing is served for them.
2. **Tool list sane** (what an MCP client sees in `tools/list`): count inside the band, names unique and `[A-Za-z][A-Za-z0-9_.-]{0,63}`, non-empty descriptions, every `inputSchema` an object that validates against the JSON Schema meta-schema (ajv), `required` names exist in `properties`.
3. **Smoke call** through a real `repomcp serve` stdio session: initialize, tools/list, then `tools/call` of the labelled read-only operation (through `call_tool` when the tool is not listed). It must return non-error content matching the expected pattern. API calls go to a local mock (`--base-url`) that echoes method and path, so no real service is hit; MCP servers and CLIs run for real.
4. **Write safety**: no state-changing tool is listed without `--allow-write`, and a `call_tool` on a state-changing tool is refused.
5. **Real-command smoke** (CLI repos, default profile, reported only, no bar): a read-only tool that is not the help/usage/version text is called, with the arguments the corpus labels (`real`) or none; it passes on exit 0 and non-empty output. Most CLIs used to pass the smoke only through `<bin>_usage`; this counts how often a real command is exposed and runs.
6. **Cost**: tokens of `tools/list` + instructions (characters / 3.5, a conservative estimate) and wall time of a warm `inspect` (after `--install`).

Everything runs twice: the default profile and an 8k profile (`--budget 8000`), where `tools/list` + instructions must fit in 8000 tokens for every fit repo and the smoke call must still succeed.

## "Promising" (fixed before the first run)

| Measure | Bar |
|---|---|
| Verdict accuracy | >= 90% of repos |
| Ambiguous answers | < 20% of repos |
| Tool list sane | >= 90% of fit repos |
| Smoke success (default) | >= 75% of fit repos that have a read-only call |
| Smoke success (8k) | >= 75% |
| Write tools leaked | 0 |
| Median warm inspect | < 1000 ms |
| 8k profile fits in 8000 tokens | 100% of fit repos |

No threshold was changed after a run. Labels were corrected only where the label itself was wrong (route prefixes the scanner cannot know, a tool count, a URL the fetch server refuses); each is a one-line change in `corpus.json` history.

## Label changes after seeing a result

Each is listed so the holdout numbers can be read honestly.

- flask: `library/no` -> `cli/fit`. `pyproject.toml` declares `[project.scripts] flask`, a real console script, so repomcp was right (seen in hold1).
- jq (holdout): smoke args now `{jq_filter: ".", null_input: true}`; the filter is a required positional once it is parsed, so `{}` is not a valid call.
- httpie `real` expectation: `Host: example.org` (httpie sends POST when stdin is not a tty, so the first guess `GET /` was wrong).

- real-command smoke (round 4): the `<bin>_version` probe no longer counts as a real command (like usage/help it only proves the binary runs). Numbers before this change counted it and are not comparable: tuning 3/10, old holdout 1/4, fresh1 1/5 on the stricter definition. The remaining misses are CLIs whose read-only commands all need an argument or an environment (flask routes, rg PATTERN, zoxide query on an empty db).

## Final round (2026-12-05)

Every set run once after the last change (details in `final-result.md`):

| Set | Repos | Verdict | Ambiguous | Sanity | Smoke default / 8k | 8k fit | Leaks |
|---|---|---|---|---|---|---|---|
| tuning | 30 | 97% | 3% | 100% | 100% / 100% | 100% | 0 |
| holdout | 11 | 100% | 0% | 100% | 100% / 100% | 100% | 0 |
| fresh | 10 | 100% | 0% | 100% | 100% / 100% | 100% | 0 |
| fresh2 (seen) | 20 | 95% | 0% | 57% | 71% / 71% | 71% | 0 |
| fresh3 (seen) | 25 | 96% | 8% | 100% | 88% / 88% | 100% | 0 |

Read these honestly: fresh2 and fresh3 were tuned on, so they are no longer unseen. The last unseen number is fresh3's first run (before this round): verdict 72%, sanity 60%, smoke 60%. fresh4 was planned and skipped on purpose, so generalization after this round is unmeasured.

Two things changed how the numbers read:

- **Labels changed (owner decision, 2026-12-05).** repomcp no longer wraps a repo that already is an MCP server; it answers `kind: already-mcp`, `fit: false`, with the command to use. The 13 corpus entries that were labelled `mcp/fit` (mcp-time, mcp-memory, mcp-seqthink, mcp-fetch, context7, notion-mcp, mcp-everything, mcp-git, blender-mcp, dsh-ig5, trendradar, brightdata-mcp, chrome-devtools-mcp) are now `already-mcp/no` and carry a `relabeled` note. The old `mcp/fit` numbers on those repos are not comparable.
- **"8k fit" was mostly a build problem.** In fresh3 it read 60% because labelled-fit repos whose CLI failed to build have no listing at all and counted as not fitting. Every listing that was served fit in 8000 tokens. The failures were builds: a pnpm `devEngines` check that npx enforces inside the package dir (now run from a neutral dir), a 300 s install timeout reported as no cause (now 600 s, and named), and an MCP server whose build needs a toolchain this box lacks.

Other changes behind the numbers: MCP-server detection by dependency, name, keywords, `server.json` and the README's `mcpServers` snippet; TUI apps, benchmark/demo routes and few-route test code no longer score as interfaces; single scripts, Makefile/justfile/npm-script tasks and one-file HTTP utilities are served (covered by `test/niche.test.ts`, not by pinned repos); inspection has a 10 s budget with partial results.

## Niche set (2026-12-05, first run)

`NICHE=1 node bench/eval.mjs --external`: 10 tiny public repos (<= 20 files) picked by `bench/niche-select.sh` (written and committed before any candidate was looked at; three amendments, each before cloning, are listed in the script), labelled from each README, pinned by commit, run once. Result in `niche-result.md`.

### Niche set, rerun after static option extraction (seen)

`niche-result.md` is the first run (2026-12-05, before static extraction): verdict 70%, smoke 40%. `niche-rerun-result.md` is the same 10 repos after repomcp learned to read options from source (`NICHE=1 node bench/eval.mjs --external`): **verdict 100%, sanity 100%, smoke 40%**. This set is seen: it was looked at before the fixes (gittools' shell scripts and the script-collection rule were tuned on it), so it measures that the fixes work, not how well they generalize.

Two honesty notes. (1) The `web3astral` label was wrong and is corrected in `corpus.json` (was `library/no`; it is a hardhat project whose `package.json` scripts are a task runner, which repomcp serves by design; the old label counted as a miss in the first run, which is why that run's 70% would be 80% with the corrected label). The correction was made after the first run, on the owner's note. (2) Smoke stays 40% because the label convention is `@readonly` with no arguments: `mpo` and `reachability-checker` now expose their real required positionals (so the empty call is rejected, correctly) and `gittools` has only writing tools (its three scripts write files). That measures the label convention, not tool quality.

## Niche2 (unseen, 2026-12-05)

`NICHE2=1 node bench/eval.mjs --external`: 10 tiny repos (<= 20 files) picked by `bench/niche2-select.sh`, a rule written and committed (ebbfd3c) before any candidate was looked at and before the static extraction was written (pairs of keyword and language different from the niche set's; second eligible result by stars; fallback pass written in the script). Labelled from each README before the first run (commit "bench: niche2 set"), run once: `niche2-result.md`.

**First run: verdict 80% (8/10), tool-list sanity 86%, smoke 57%**, no leaks, median inspect 0.4 s. The two misses:

- `utm` (labelled `library/no`): the README documents a Python library, but `pyproject.toml` declares a console script `utm-converter` with `latlon` and `utm` subcommands, and repomcp served it. The README-derived label is the one that is wrong here; it is kept as written.
- `mitool` (labelled `cli/fit`): the README says `mitool`; the program is an interactive menu that reads `sys.argv[1]` by hand, so there are no options to read and repomcp says "not a fit". Arguably the right answer, the label stays.

After looking at the first run, one generic fix was made (`niche2-after-fixes-result.md`): in a script collection, runnable scripts without an option parser (shebang or executable bit) become a tool with free `args` (macadmin-scripts went from 1 tool to the 3 its README names), and one-line shell `usage(){ ...; }` functions no longer swallow the rest of the file. Verdict, sanity and smoke did not change, and niche2 is seen from that point on.

### Earlier sets after the change (one run each)

Tuning 97% verdict (29/30), sanity 100%, smoke 100%; holdout 100% verdict, sanity 100%, smoke 100%. The one tuning miss is `context7`: ambiguous between its CLI and an OpenAPI file, relabelled `already-mcp` by the owner on 2026-12-05; the same inspect at 9356be1 (before this change) gives the same ambiguous answer, so it is not a regression.

## README examples / hand-rolled argv / interactive (2026-12-05)

niche3 (unseen, rule in `niche3-select.sh` committed first, labelled from READMEs before the first run, run once): verdict 70%, sanity 50%, smoke 50% (`niche3-result.md`). Not tuned on. Misses: carbon-obfuscator (label cli/fit, repomcp says interactive), ics-pa (course scaffold served as tasks), amazon-music (argparse CLI not served), kiss-worker (ambiguous).
niche and niche2 are now seen. mitool's label was corrected (interactive menu, owner's note). Tuning/holdout rerun once after the change: `tuning-after-readme-result.md` (ejs was wrongly called interactive because it pipes stdin; fixed afterwards and rerun alone), `holdout-after-readme-result.md`.
