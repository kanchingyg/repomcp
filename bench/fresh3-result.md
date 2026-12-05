fresh3 (25 repos by bench/fresh3-select.sh, labelled from READMEs before the first run, run ONCE after the round-5 rework, not tuned on):

| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| moneyprinterv2 | app/no | unknown/no | 0 | 227 | - | - | - | - | real - |  |
| ava | cli/fit | cli/no X | 0 | 234 | - | - | - | - | real - | exited 2: build code), or install it yourself: npm install -g --ignore-scripts . Not insta |
| ink | library/no | app/no | 0 | 287 | - | - | - | - | real - |  |
| yazi | app/no | cli/ambiguous X | 0 | 263 | - | - | - | - | real - |  |
| gitleaks | cli/fit | cli/fit | 5 | 292 | 984 | ok | 984 | ok | real none |  |
| mcpo | cli/fit | cli/fit | 2 | 726 | 227 | ok | 227 | ok | real none |  |
| swagger-parser | library/no | library/no | 0 | 175 | - | - | - | - | real - |  |
| typia | library/no | api/fit X | 3 | 389 | - | - | - | - | real - |  |
| bichon | app/no | cli/no | 0 | 420 | - | - | - | - | real - |  |
| prest | app/no | app/no | 0 | 228 | - | - | - | - | real - |  |
| douyin-api | api/fit | cli/ambiguous | 0 | 100138 | - | - | - | - | real - |  |
| brightdata-mcp | mcp/fit | library/no X | 0 | 597 | - | - | - | - | real - | exited 2: omcp: Nothing to serve. Looks like a library (package.json) with no CLI or HTTP  |
| chrome-devtools-mcp | mcp/fit | cli/no X | 0 | 184 | - | - | - | - | real - | exited 2: build code), or install it yourself: npm install -g --ignore-scripts . Not insta |
| webclaw | cli/fit | mcp/ambiguous | 0 | 165 | - | - | - | - | real - |  |
| radar | app/no | cli/no | 0 | 1341 | - | - | - | - | real - |  |
| drf-yasg | library/no | library/no | 0 | 155 | - | - | - | - | real - |  |
| swagger-client | library/no | library/no | 0 | 183 | - | - | - | - | real - |  |
| express-rate-limit | library/no | library/no | 0 | 133 | - | - | - | - | real - |  |
| aw-server-rust | api/fit | cli/no X | 0 | 754 | - | - | - | - | real - | exited 2: 's build code), or install it yourself: cargo install --path aw-server Not insta |
| posting | app/no | cli/fit X | 3 | 939 | - | - | - | - | real - |  |
| flaresolverr | api/fit | api/fit | 4 | 604 | 458 | ok | 458 | ok | real - |  |
| apihub | api/fit | api/fit | 168 | 1353 | 4635 | ok | 4635 | ok | real - |  |
| maxun | app/no | library/no | 0 | 799 | - | - | - | - | real - |  |
| svix | api/fit | api/fit | 44 | 1453 | 4157 | ok | 4157 | ok | real - |  |
| go-swagger | cli/fit | cli/fit | 21 | 5692 | 583 | ok | 583 | ok | real fail: [stderr] the required arguments `{old spec}` and `{new spec} |  |

verdict 72% (bar 90%) | ambiguous 3/25 (2 correct) = 12% (must stay under 20%) | sanity 60% (90%) | smoke default 60% / 8k 60% (75%) | leaks 0 (0) | real-command smoke 0% (0/4, reported only) | median inspect 389ms (<1000) | 8k fit 60% (100%) | median tokens default 458, 8k 458
PROMISING: NO

Misses by class: not built or not installed with --install (ava, chrome-devtools-mcp, aw-server-rust, causes not yet diagnosed); MCP server without a bin/declared entry served as library (brightdata-mcp); library/TUI/app with a helper CLI or routes served confidently (typia api/fit, posting cli/fit); ambiguous where the label is app (yazi) or only partly right (douyin-api, webclaw); radar/bichon/maxun kind differs but not-fit is correct; douyin-api inspect took 100s (slow route/spec scan).

fresh2 rerun (SEEN data, tuned on in round 5): verdict 90%, sanity 67%, smoke 86/86, 8k fit 89%, ambiguous 0%. Before: 55/44/71/78. Remaining: herdr (needs Zig), trendradar (its MCP entry crashes on a pydantic import in this box), whodb (308 commands vs label band 1-80).
