Final round (all five sets, one run each, after the already-mcp / niche-repo work; fresh2 and fresh3 are seen data, tuned on). Labels of MCP-server repos changed to already-mcp/no on 2026-12-05 by owner decision (existing MCP servers are reported, not wrapped); 13 corpus entries carry a `relabeled` note.

### tuning
verdict 97% (bar 90%) | ambiguous 1/30 (0 correct) = 3% (must stay under 20%) | sanity 100% (90%) | smoke default 100% / 8k 100% (75%) | leaks 0 (0) | real-command smoke 30% (3/10, reported only) | median inspect 326ms (<1000) | 8k fit 100% (100%) | median tokens default 934, 8k 934

### holdout
verdict 100% (bar 90%) | ambiguous 0/11 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 100% / 8k 100% (75%) | leaks 0 (0) | real-command smoke 25% (1/4, reported only) | median inspect 218ms (<1000) | 8k fit 100% (100%) | median tokens default 950, 8k 950

### fresh
verdict 100% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 100% (90%) | smoke default 100% / 8k 100% (75%) | leaks 0 (0) | real-command smoke 20% (1/5, reported only) | median inspect 257ms (<1000) | 8k fit 100% (100%) | median tokens default 451, 8k 451

### fresh2
verdict 95% (bar 90%) | ambiguous 0/20 (0 correct) = 0% (must stay under 20%) | sanity 57% (90%) | smoke default 71% / 8k 71% (75%) | leaks 0 (0) | real-command smoke 0% (0/7, reported only) | median inspect 662ms (<1000) | 8k fit 71% (100%) | median tokens default 296, 8k 296

### fresh3
verdict 96% (bar 90%) | ambiguous 2/25 (2 correct) = 8% (must stay under 20%) | sanity 100% (90%) | smoke default 88% / 8k 88% (75%) | leaks 0 (0) | real-command smoke 0% (0/4, reported only) | median inspect 358ms (<1000) | 8k fit 100% (100%) | median tokens default 583, 8k 583

Known misses: context7 (a CLI and an MCP package in one monorepo: ambiguous), herdr (its build needs Zig), aw-server-rust (a Rust server labelled api, served as its launcher CLI; no Rust route mounts are known). fresh2 sanity 57% is mostly tool-count bands (whodb lists 103 commands against a 1-80 band) and its smoke 71% is two CLIs that need an argument or environment. fresh4 (a new unseen set) was skipped by owner decision, so there is no number on unseen repos after this round; fresh2 and fresh3 were tuned on.
