| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| petstore | api/fit | api/fit | 19 | 322 | 894 | ok | 894 | ok | real - |  |
| museum | api/fit | api/fit | 8 | 338 | 730 | ok | 730 | ok | real - |  |
| stripe | api/fit | api/fit | 1140 | 1528 | 26706 | ok | 3370 | ok (meta) | real - |  |
| github-rest | api/fit | api/fit | 1288 | 723 | 13198 | ok | 2581 | ok (meta) | real - |  |
| slack | api/fit | api/fit | 174 | 205 | 11930 | ok | 7225 | ok | real - |  |
| plaid | api/fit | api/fit | 351 | 1246 | 36581 | ok | 2821 | ok | real - |  |
| box | api/fit | api/fit | 297 | 290 | 21626 | ok | 3534 | ok | real - |  |
| mcp-time | already-mcp/no | already-mcp/no | 0 | 219 | - | - | - | - | real - |  |
| mcp-memory | already-mcp/no | already-mcp/no | 0 | 183 | - | - | - | - | real - |  |
| mcp-seqthink | already-mcp/no | already-mcp/no | 0 | 176 | - | - | - | - | real - |  |
| mcp-fetch | already-mcp/no | already-mcp/no | 0 | 233 | - | - | - | - | real - |  |
| context7 | already-mcp/no | cli/ambiguous X | 0 | 2960 | - | - | - | - | real - |  |
| httpie | cli/fit | cli/fit | 14 | 5409 | 1488 | ok (readme args) | 1488 | ok | real ok |  |
| cookiecutter | cli/fit | cli/fit | 3 | 684 | 340 | ok | 340 | ok | real none |  |
| black | cli/fit | cli/fit | 6 | 2967 | 1493 | ok | 1493 | ok | real fail: (no output) |  |
| pre-commit | cli/fit | cli/fit | 20 | 5413 | 454 | ok | 454 | ok | real fail: (no output) |  |
| fd | cli/fit | cli/fit | 2 | 717 | 1875 | ok (readme args) | 1875 | ok | real fail: (no output) |  |
| ripgrep | cli/fit | cli/fit | 3 | 419 | 324 | ok | 324 | ok | real none |  |
| age | cli/fit | cli/fit | 3 | 285 | 314 | ok | 314 | ok | real none |  |
| yq | cli/fit | cli/fit | 2 | 323 | 1756 | ok | 1756 | ok | real ok |  |
| http-server | cli/fit | cli/fit | 3 | 298 | 338 | ok | 338 | ok | real none |  |
| ejs | cli/fit | cli/fit | 1 | 326 | 624 | ok (readme args) | 624 | ok | real fail: [stderr] ejs: ENOENT: no such file or directory, open './dat |  |
| realworld-express | api/fit | api/fit | 20 | 250 | 934 | ok | 934 | ok | real - |  |
| fastapi-template | api/fit | api/fit | 23 | 375 | 717 | ok | 717 | ok | real - |  |
| realworld-gin | api/fit | api/fit | 18 | 335 | 655 | ok | 655 | ok | real - |  |
| lodash | library/no | unknown/no | 0 | 253 | - | - | - | - | real - |  |
| click | library/no | library/no | 0 | 695 | - | - | - | - | real - |  |
| rich | library/no | cli/no | 0 | 685 | - | - | - | - | real - |  |
| excalidraw | app/no | app/no | 0 | 410 | - | - | - | - | real - |  |
| commerce | app/no | app/no | 0 | 174 | - | - | - | - | real - |  |

verdict 97% (bar 90%) | ambiguous 1/30 (0 correct) = 3% (must stay under 20%) | sanity 100% (90%) | smoke default 100% / 8k 100% (75%) | leaks 0 (0) | real-command smoke 20% (2/10, reported only) | median inspect 338ms (<1000) | 8k fit 100% (100%) | median tokens default 934, 8k 934
PROMISING: YES
