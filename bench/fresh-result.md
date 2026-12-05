| repo | expect | got | tools | inspect ms | tok | smoke | tok 8k | smoke 8k | real | issues |
|---|---|---|---|---|---|---|---|---|---|---|
| openai | api/fit | api/fit | 414 | 532 | 14627 | ok | 3015 | ok | real - |  |
| discord | api/fit | api/fit | 249 | 655 | 10781 | ok | 2714 | ok | real - |  |
| blender-mcp | already-mcp/no | already-mcp/no | 0 | 552 | - | - | - | - | real - |  |
| xz | cli/fit | cli/fit | 3 | 390 | 236 | ok | 236 | ok | real none |  |
| gum | cli/fit | cli/no X | 0 | 272 | - | - | - | - | real - | exited 2: a menu or prompts that need a person. A tool call has no terminal and stdin is c |
| zoxide | cli/fit | cli/fit | 14 | 245 | 451 | ok | 451 | ok | real fail: [stderr] zoxide: no match found [exit 1] |  |
| pipx | cli/fit | cli/fit | 36 | 6408 | 645 | ok | 645 | ok | real ok |  |
| lint-staged | cli/fit | cli/fit | 3 | 301 | 283 | ok | 283 | ok | real none |  |
| axios | library/no | library/no | 0 | 405 | - | - | - | - | real - |  |
| uptime-kuma | app/no | library/no | 0 | 366 | - | - | - | - | real - |  |

verdict 90% (bar 90%) | ambiguous 0/10 (0 correct) = 0% (must stay under 20%) | sanity 86% (90%) | smoke default 86% / 8k 86% (75%) | leaks 0 (0) | real-command smoke 20% (1/5, reported only) | median inspect 405ms (<1000) | 8k fit 86% (100%) | median tokens default 451, 8k 451
PROMISING: NO
