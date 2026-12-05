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
NICHE3=1 node bench/eval.mjs --external        # 10 tiny repos picked by niche3-select.sh (rule committed first), labelled before the first run, run once; SEEN now
NICHE4=1 node bench/eval.mjs --external        # 10 tiny repos picked by niche4-select.sh, same discipline, run once; the last unseen set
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

## Final numbers (2026-12-05)

Each set is stored as `bench/<set>-result.md` (only the latest run per set is kept). Every set was run once after the last code change.

| Set | Repos | Verdict | Ambiguous | Sanity | Smoke default / 8k | 8k fit | Leaks | Status |
|---|---|---|---|---|---|---|---|---|
| tuning | 30 | 97% | 3% | 100% | 100% / 100% | 100% | 0 | tuned on |
| holdout | 11 | 100% | 0% | 100% | 100% / 100% | 100% | 0 | seen |
| fresh | 10 | 90% | 0% | 86% | 86% / 86% | 86% | 0 | tuned on |
| fresh2 | 20 | 95% | 0% | 71% | 86% / 86% | 86% | 0 | tuned on |
| fresh3 | 25 | 88% | 8% | 100% | 88% / 88% | 100% | 0 | tuned on |
| niche | 10 | 100% | 0% | 100% | 60% / 60% | 100% | 0 | tuned on |
| niche2 | 10 | 90% | 0% | 100% | 67% / 67% | 100% | 0 | tuned on |
| niche3 | 10 | 100% | 0% | 100% | 75% / 75% | 100% | 0 | tuned on (first run was 70% / 50% / 50%) |
| **niche4** | 10 | **80%** | 0% | 67% | 33% / 33% | 67% | 0 | **unseen, first and only run** |

Read these honestly:

- **The only number that says how it generalizes is the first run of an unseen set.** For tiny repos that is niche2 80%, niche3 70%, niche4 80% verdict (mean 77%), with tool-list sanity 86 / 50 / 67% and smoke 57 / 50 / 33%. Bigger unseen repos: fresh3's first run was 72% verdict. Every other row was tuned on, so it only shows that the fixes work.
- niche4 was run once after the fixes for niche3 were committed (7ed1a7a), with its rule committed first (3a25203) and its labels committed before the run (1c36c7e). Its two misses were not tuned on: `tokentap` (labelled app/no from its README, a live dashboard plus a launcher; repomcp serves its six subcommands, which is arguable because the README also documents `start`, `claude`, `run` with options and a TUI that blocks) and `tor-relay-scanner-go` (a Go `main` at `cmd/main.go` with no subdirectory is not found as a declared command: a real static-detection gap, left unfixed so the number stays the first-run number). Sanity and smoke are low because a labelled-fit repo that is missed counts against them, and because the three fit repos write files or need the network, so `@readonly` finds no call to try (`codex-intel-converter`).
- Rerun of the seen sets after this round: no regression came from this round's changes. fresh dropped to 90% (`gum` is interactive, from the previous round) and fresh3 to 88% (`yazi`, `bichon`, `aw-server-rust` are served as CLIs; the same answer comes from the commit before this round). niche2 went from 80% to 90% (`mitool` was relabelled earlier).
- **Labels changed after seeing a result (this round).** `carbon-obfuscator` was `cli/fit`, written from a README that shows no options. The program asks for the file name with `input()` and has no argument parser, so repomcp's "interactive, not served" is right; the label is now `cli/no` with a `relabeled` note. Without that change niche3 would read 90% after the fixes. Earlier changes: `web3astral`, `utm`, `mitool` (see below), and the 13 `mcp/fit` entries relabelled `already-mcp/no` by owner decision.

### What the niche3 misses were (classes, all generic)

- `amazon-music` (argparse CLI not served): the command is declared in `setup.py`, its parser is in the entry module, and the README opens by describing a hosted API, which scored the declared command below the bar; and the package installs without its dependencies, so `amz --help` crashes and the crawl found nothing. Fixes: a declared python/node command whose options are readable from source and that the README calls with arguments gets a documented-command score; static options are used also when the installed command dies on `--help`.
- `ics-pa` (course scaffold served as tasks): a README about assignments, labs or students in a class, or a Makefile with a `submit`/`grade` target next to such words, marks a scaffold. Its candidates lose 45 points and the verdict is not-fit with that cause.
- `kiss-worker` (ambiguous, nothing listed): npm scripts that are only lifecycle names (`start`, `deploy`, `secret`) are not a toolbox; and an ambiguous shortlist now drops candidates that would list no tool, serves the one that remains, and shows each remaining candidate's tools.
- `carbon-obfuscator`: the label was wrong (above).
- Sanity 50% was not a separate class: labelled-fit repos that were not served count as failing sanity, so it followed the three misses above.

### History of this benchmark (details kept in this file, result files only for the latest run)

- Round 3 fresh2 first run, fresh3 first run (72% / 60% / 60%), niche first run (70% verdict, 40% smoke; 100% after static option extraction), niche2 first run (80% / 86% / 57%), niche3 first run (70% / 50% / 50%).
- repomcp no longer wraps a repo that already is an MCP server (`kind: already-mcp`, `fit: false`, with the command to use); 13 corpus entries were relabelled for that (owner decision, 2026-12-05).
- "8k fit" was mostly a build problem: labelled-fit repos whose CLI failed to build have no listing at all and counted as not fitting. Every listing that was served fit in 8000 tokens.
- niche `web3astral` was labelled `library/no` but is a hardhat task runner, served by design; corrected on the owner's note, which is why the first niche run's 70% would be 80% with the right label. niche2 `utm` (label `library/no`, but `pyproject.toml` declares a console script) and `mitool` (label `cli/fit`, but an interactive menu; corrected with the owner's note) were kept or corrected as stated in `corpus.json`.
- Generic fixes made after a first run, each before the set was called seen: script collections list runnable scripts without an option parser as a tool with free `args`; one-line shell `usage(){ ...; }` functions no longer swallow the file; a README example is evidence of shape for a hand-rolled script; interactive programs (menus, `input()` prompts) are reported as such, and piping stdin is not a prompt (`ejs`).
