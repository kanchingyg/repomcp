| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| petstore | api/fit | api/fit | 19 | 340 | 894 | ok | 894 | ok | real - |  |
| museum | api/fit | api/fit | 8 | 398 | 730 | ok | 730 | ok | real - |  |
| stripe | api/fit | api/fit | 1140 | 1717 | 26706 | ok | 3370 | ok (meta) | real - |  |
| github-rest | api/fit | api/fit | 1288 | 851 | 13198 | ok | 2581 | ok (meta) | real - |  |
| slack | api/fit | api/fit | 174 | 522 | 11930 | ok | 7225 | ok | real - |  |
| plaid | api/fit | api/fit | 351 | 1023 | 36581 | ok | 2821 | ok | real - |  |
| box | api/fit | api/fit | 297 | 372 | 21626 | ok | 3534 | ok | real - |  |
| mcp-time | already-mcp/no | already-mcp/no | 0 | 188 | - | - | - | - | real - |  |
| mcp-memory | already-mcp/no | already-mcp/no | 0 | 210 | - | - | - | - | real - |  |
| mcp-seqthink | already-mcp/no | already-mcp/no | 0 | 163 | - | - | - | - | real - |  |
| mcp-fetch | already-mcp/no | already-mcp/no | 0 | 177 | - | - | - | - | real - |  |
| context7 | already-mcp/no | cli/ambiguous X | 0 | 2617 | - | - | - | - | real - |  |
| httpie | cli/fit | cli/fit | 14 | 3638 | 1488 | ok (readme args) | 1488 | ok | real ok |  |
| cookiecutter | cli/fit | cli/fit | 3 | 657 | 340 | ok | 340 | ok | real none |  |
| black | cli/fit | cli/fit | 3 | 1206 | 1458 | ok | 1458 | ok | real fail: (no output) |  |
| pre-commit | cli/fit | cli/fit | 20 | 3385 | 454 | ok | 454 | ok | real fail: (no output) |  |
| fd | cli/fit | cli/fit | 2 | 217 | 1875 | ok (readme args) | 1875 | ok | real fail: (no output) |  |
| ripgrep | cli/fit | cli/fit | 3 | 238 | 324 | ok | 324 | ok | real none |  |
| age | cli/fit | cli/fit | 3 | 226 | 314 | ok | 314 | ok | real none |  |
| yq | cli/fit | cli/fit | 2 | 269 | 1756 | ok | 1756 | ok | real ok |  |
| http-server | cli/fit | cli/fit | 3 | 321 | 338 | ok | 338 | ok | real none |  |
| ejs | cli/fit | cli/no X | 0 | 208 | - | - | - | - | real - | exited 2: a menu or prompts that need a person. A tool call has no terminal and stdin is c |
| realworld-express | api/fit | api/fit | 20 | 294 | 934 | ok | 934 | ok | real - |  |
| fastapi-template | api/fit | api/fit | 23 | 396 | 717 | ok | 717 | ok | real - |  |
| realworld-gin | api/fit | api/fit | 18 | 182 | 655 | ok | 655 | ok | real - |  |
| lodash | library/no | unknown/no | 0 | 292 | - | - | - | - | real - |  |
| click | library/no | library/no | 0 | 538 | - | - | - | - | real - |  |
| rich | library/no | cli/no | 0 | 505 | - | - | - | - | real - |  |
| excalidraw | app/no | app/no | 0 | 435 | - | - | - | - | real - |  |
| commerce | app/no | app/no | 0 | 186 | - | - | - | - | real - |  |

verdict 93% (bar 90%) | ambiguous 1/30 (0 correct) = 3% (must stay under 20%) | sanity 95% (90%) | smoke default 95% / 8k 95% (75%) | leaks 0 (0) | real-command smoke 20% (2/10, reported only) | median inspect 372ms (<1000) | 8k fit 95% (100%) | median tokens default 934, 8k 934
PROMISING: NO
